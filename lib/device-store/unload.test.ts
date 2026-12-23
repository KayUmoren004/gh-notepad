import { IDBDatabase, IDBFactory, IDBKeyRange, IDBTransaction } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteDeviceData, openDeviceStore, type DeviceStore } from ".";

const account = { id: 9, login: "octo-member" };
const other = { id: 10, login: "octo-other" };

/**
 * A browser's localStorage, for tests: `Storage`'s shape over a map, which
 * outlives the page as localStorage does. With `quota` (in characters of keys
 * and values), a write that would go over it throws as a full localStorage does.
 */
function fakeStorage({ quota = Infinity } = {}): Storage {
  const map = new Map<string, string>();
  const used = () => [...map].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  return {
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      const before = map.get(key);
      const size = used() - (before === undefined ? 0 : key.length + before.length) + key.length + value.length;
      if (size > quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      map.set(key, value);
    },
    removeItem: (key) => void map.delete(key),
    clear: () => map.clear(),
  };
}

const keysOf = (storage: Storage) => Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "");

/**
 * A page the browser can tear down, as Chromium does on a reload or tab close:
 * `pagehide` and `visibilitychange` fire, and then every IndexedDB transaction
 * the page started but hadn't committed by the time its listeners returned is
 * aborted, as is any it starts afterwards (a little stricter than Chromium,
 * which also lets the listeners' promise callbacks run). A transaction
 * auto-commits only once its requests have answered, which takes a trip to
 * the database the page no longer gets; one whose requests are all issued and
 * that was told to `commit()` lands.
 *
 * `engine: "webkit"` is Safari on iOS, which loses an edit made just before a
 * navigation even so: there not even a committed transaction is sure to land
 * once the page is torn down or frozen in the back/forward cache, so every
 * transaction the page started that hadn't completed is lost.
 */
function tearablePage({ engine = "chromium" }: { engine?: "chromium" | "webkit" } = {}) {
  const page = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", doc);

  const open = new Map<IDBTransaction, { committed: boolean }>();
  let gone = false;
  const transaction = IDBDatabase.prototype.transaction;
  const commit = IDBTransaction.prototype.commit;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    // Nothing the page starts once it is gone reaches the database.
    if (gone) throw new DOMException("The page is gone", "InvalidStateError");
    const started = transaction.apply(this, args);
    open.set(started, { committed: false });
    const done = () => open.delete(started);
    started.addEventListener("complete", done);
    started.addEventListener("abort", done);
    return started;
  });
  vi.spyOn(IDBTransaction.prototype, "commit").mockImplementation(function (this: IDBTransaction) {
    const state = open.get(this);
    if (state) state.committed = true;
    commit.call(this);
  });

  return {
    /**
     * Reload or close the tab: the page's last events, then everything it hadn't committed is gone.
     * `{ pagehide: false }` is a phone discarding a page in the background after only hiding it.
     */
    tearDown({ pagehide = true } = {}) {
      if (pagehide) page.dispatchEvent(new Event("pagehide"));
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      gone = true;
      for (const [started, { committed }] of open) {
        if (!committed) started.abort();
        else if (engine === "webkit") loseCommitted(started);
      }
    },
    /** The next page load: a fresh page, which the torn-down one's leftovers can't reach. */
    load() {
      gone = false;
      open.clear();
      doc.visibilityState = "visible";
    },
  };
}

/**
 * Rolls back a transaction that was told to `commit()` but hasn't completed.
 * IndexedDB has no way to: this reaches into fake-indexeddb, whose `abort()`
 * refuses a committing transaction, by putting it back to active first.
 */
function loseCommitted(transaction: IDBTransaction) {
  const internals = transaction as unknown as { _state: string };
  if (internals._state !== "committing") return;
  internals._state = "active";
  transaction.abort();
}

/** The store as the next page load finds it. */
async function reopen(
  page: ReturnType<typeof tearablePage>,
  indexedDB: IDBFactory,
  { storage, as = account }: { storage?: Storage; as?: typeof account } = {},
): Promise<DeviceStore> {
  // Let the torn-down page's committed transactions finish.
  await new Promise((resolve) => setTimeout(resolve, 20));
  page.load();
  return openDeviceStore({ account: as, indexedDB, IDBKeyRange, writeDelayMs: 0, storage });
}

/** A torn-down page whose write was aborted says so as it retries; that page is gone, so nobody hears it. */
function silenceRetries() {
  const error = console.error;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (args[0] !== "Saving to this device failed; retrying") error(...args);
  });
}

describe("an edit made just before the page goes away", () => {
  let page: ReturnType<typeof tearablePage>;
  /** The torn-down pages' stores: their timers would outlive the test, so they are closed once it is over. */
  const leftBehind: DeviceStore[] = [];
  async function openPage(indexedDB: IDBFactory, storage?: Storage) {
    const store = await openDeviceStore({ account, indexedDB, IDBKeyRange, storage });
    leftBehind.push(store);
    return store;
  }
  beforeEach(() => {
    page = tearablePage();
    silenceRetries();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const store of leftBehind.splice(0)) await store.close();
  });

  it("is still on the device after a reload straight after it: a tag, a body edit and a rename", async () => {
    const indexedDB = new IDBFactory();
    const store = await openPage(indexedDB);
    const id = store.createNote();
    store.rename(id, "Garden");
    store.editBody(id, "Raised beds");
    await store.flush();

    store.setTags(id, ["home"]);
    store.editBody(id, "Raised beds, then more");
    store.rename(id, "Garden plan");
    page.tearDown();

    const next = await reopen(page, indexedDB);
    expect(next.note(id)).toMatchObject({ title: "Garden plan", body: "Raised beds, then more", tags: ["home"], synced: false });
    await next.close();
  });

  it("is still on the device when the page goes away while an earlier write is still under way", async () => {
    const indexedDB = new IDBFactory();
    const store = await openPage(indexedDB);
    const id = store.createNote();
    store.rename(id, "Kitchen");
    void store.flush();

    store.setTags(id, ["shelves"]);
    page.tearDown();

    const next = await reopen(page, indexedDB);
    expect(next.note(id)).toMatchObject({ title: "Kitchen", tags: ["shelves"] });
    await next.close();
  });

  it("is still on the device when a phone discards the page after only hiding it", async () => {
    const indexedDB = new IDBFactory();
    const store = await openPage(indexedDB);
    const id = store.createNote();
    store.rename(id, "Porch");
    store.setTags(id, ["outdoors"]);
    page.tearDown({ pagehide: false });

    const next = await reopen(page, indexedDB);
    expect(next.note(id)).toMatchObject({ title: "Porch", tags: ["outdoors"] });
    await next.close();
  });
});

describe("an edit made just before Safari navigates away, where even a committed write can be lost", () => {
  let page: ReturnType<typeof tearablePage>;
  const leftBehind: DeviceStore[] = [];
  async function openPage(indexedDB: IDBFactory, storage: Storage, as = account) {
    const store = await openDeviceStore({ account: as, indexedDB, IDBKeyRange, storage });
    leftBehind.push(store);
    return store;
  }
  beforeEach(() => {
    page = tearablePage({ engine: "webkit" });
    silenceRetries();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const store of leftBehind.splice(0)) await store.close();
  });

  it("comes back from the journal: a tag, a body edit and a rename", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Garden");
    store.editBody(id, "Raised beds");
    await store.flush();

    store.setTags(id, ["home"]);
    store.editBody(id, "Raised beds, then more");
    store.rename(id, "Garden plan");
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(id)).toMatchObject({ title: "Garden plan", body: "Raised beds, then more", tags: ["home"], saved: true, synced: false });
    await next.close();
    // Written to IndexedDB on the way, so it outlasts the journal.
    expect(keysOf(storage)).toEqual([]);
    const after = await reopen(page, indexedDB, { storage: fakeStorage() });
    expect(after.note(id)).toMatchObject({ title: "Garden plan", tags: ["home"] });
    await after.close();
  });

  it("comes back when the page goes away straight after the change, in the same task", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Kitchen");
    await store.flush();

    // A script that tags the note and navigates at once: not even a microtask in between.
    store.setTags(id, ["shelves"]);
    page.tearDown({ pagehide: false });

    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(id)).toMatchObject({ title: "Kitchen", tags: ["shelves"] });
    await next.close();
  });

  it("stays gone: a note deleted for good and a new note never written", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const gone = store.createNote();
    store.rename(gone, "Old list");
    const kept = store.createNote();
    store.rename(kept, "Keeper");
    await store.flush();

    store.trashNote(gone);
    store.deleteNoteForever(gone);
    const fresh = store.createNote();
    store.rename(fresh, "Brand new");
    store.editBody(kept, "Still here");
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(gone)).toBeUndefined();
    expect(next.note(fresh)).toMatchObject({ title: "Brand new" });
    expect(next.note(kept)).toMatchObject({ title: "Keeper", body: "Still here" });
    expect([...next.getState().notes.values()].map((note) => note.title).sort()).toEqual(["Brand new", "Keeper"]);
    await next.close();
  });

  it("comes back for folders: one made and one renamed", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const notebook = store.personalNotebook;
    store.createFolder(notebook, "", "Projects");
    const id = store.createNote({ folder: "Projects" });
    store.rename(id, "Plan");
    await store.flush();

    store.renameFolder(notebook, "Projects", "Work");
    store.createFolder(notebook, "", "Garden");
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect([...next.getState().folders.values()].map((folder) => folder.path).sort()).toEqual(["Garden", "Work"]);
    expect(next.note(id)).toMatchObject({ folder: "Work", title: "Plan" });
    await next.close();
  });

  it("is journalled only until IndexedDB has it", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    storage.setItem("notepad:octo-member:sidebar", "open");
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Garden");
    await Promise.resolve();
    expect(keysOf(storage).length).toBeGreaterThan(1);

    await store.flush();
    expect(keysOf(storage)).toEqual(["notepad:octo-member:sidebar"]);
  });

  it("is kept to its account: another account never sees it, and removing the account's device data removes it", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Private");
    page.tearDown();

    const otherStore = await reopen(page, indexedDB, { storage, as: other });
    expect(otherStore.note(id)).toBeUndefined();
    expect(otherStore.getState().notes.size).toBe(0);
    await otherStore.close();

    await deleteDeviceData(account, { indexedDB, storage });
    expect(keysOf(storage)).toEqual([]);
    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(id)).toBeUndefined();
    await next.close();
  });

  it("journals nothing the sync engine writes: a pull of many notes, its folders and the notebook's head", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const notebook = store.personalNotebook;
    store.sync.locate(notebook, { owner: account.login, repo: "my-notes", branch: "main" });
    const pulled = Array.from({ length: 1_000 }, (_, index) => {
      const id = `pulled-${index}`;
      const text = `---\nid: ${id}\n---\nNote ${index}, from the notebook\n`;
      return { id, base: { path: `Pulled/Note ${index}.md`, text, sha: `sha-${index}` }, device: { path: `Pulled/Note ${index}.md`, text } };
    });
    store.sync.applyPull(notebook, "c1", pulled, [{ path: "Pulled", base: "Pulled" }]);
    await Promise.resolve();
    expect(keysOf(storage)).toEqual([]);
    store.sync.applyPull(notebook, "c2", [{ id: "pulled-0", remove: true }]);
    await store.flush();
    expect(keysOf(storage)).toEqual([]);
    expect(store.getState().notes.size).toBe(999);
  });

  it("keeps an edit's entry through a sync write to the same note, until a write carrying the edit completes", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Garden");
    await store.flush();

    store.editBody(id, "Raised beds");
    await Promise.resolve();
    const entry = keysOf(storage).map((key) => storage.getItem(key));
    expect(entry).toHaveLength(1);
    // The push that sends the edit lands before the trailing write: the note is marked synced.
    const record = store.sync.records(store.personalNotebook).find((candidate) => candidate.id === id)!;
    store.sync.applyPush(store.personalNotebook, "head-1", [{ id, base: { path: record.path, text: record.text, sha: "sha-1" } }]);
    await Promise.resolve();
    expect(keysOf(storage).map((key) => storage.getItem(key))).toEqual(entry);
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(id)).toMatchObject({ title: "Garden", body: "Raised beds" });
    await next.close();
  });

  it("drops an edit's entry once a sync write carrying the edit completes", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Garden");
    store.editBody(id, "Raised beds");
    await Promise.resolve();
    expect(keysOf(storage)).toHaveLength(1);
    const record = store.sync.records(store.personalNotebook).find((candidate) => candidate.id === id)!;
    store.sync.applyPush(store.personalNotebook, "head-1", [{ id, base: { path: record.path, text: record.text, sha: "sha-1" } }]);
    await store.flush();
    expect(keysOf(storage)).toEqual([]);
  });

  it("comes back when the member dismissed a conflict notice", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage();
    const store = await openPage(indexedDB, storage);
    const notebook = store.personalNotebook;
    const note = store.createNote();
    const copy = store.createNote();
    store.sync.addConflicts([{ notebook, noteId: note, copyId: copy, title: "Untitled" }]);
    await store.flush();
    expect(store.sync.conflicts()).toHaveLength(1);

    store.sync.dismissConflict(copy);
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect(next.sync.conflicts()).toEqual([]);
    await next.close();
  });

  it("falls back to IndexedDB alone when localStorage is full, without bringing back an older journalled version", async () => {
    const indexedDB = new IDBFactory();
    const storage = fakeStorage({ quota: 4_000 });
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Garden");
    store.editBody(id, "Raised beds");
    await store.flush();

    store.setTags(id, ["home"]);
    await Promise.resolve();
    // Too big for what localStorage has left: that version can't be journalled.
    store.editBody(id, "x".repeat(5_000));
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    // As before the journal: Safari loses the edits that never reached IndexedDB, and no half of them comes back.
    expect(next.note(id)).toMatchObject({ title: "Garden", body: "Raised beds", tags: [] });
    expect(keysOf(storage)).toEqual([]);
    await next.close();
  });

  it("with localStorage full, keeps what IndexedDB guarantees where the browser lets a committed write land", async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    page = tearablePage();
    silenceRetries();
    const indexedDB = new IDBFactory();
    const storage = fakeStorage({ quota: 0 });
    const store = await openPage(indexedDB, storage);
    const id = store.createNote();
    store.rename(id, "Porch");
    store.setTags(id, ["outdoors"]);
    page.tearDown();

    const next = await reopen(page, indexedDB, { storage });
    expect(next.note(id)).toMatchObject({ title: "Porch", tags: ["outdoors"] });
    await next.close();
  });
});

import { IDBDatabase, IDBFactory, IDBKeyRange, IDBTransaction } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDeviceStore, type DeviceStore } from ".";

const account = { id: 9, login: "octo-member" };

/**
 * A page the browser can tear down, as Chromium does on a reload or tab close:
 * `pagehide` and `visibilitychange` fire, and then every IndexedDB transaction
 * the page started but hadn't committed by the time its listeners returned is
 * aborted, as is any it starts afterwards (a little stricter than Chromium,
 * which also lets the listeners' promise callbacks run). A transaction
 * auto-commits only once its requests have answered, which takes a trip to
 * the database the page no longer gets; one whose requests are all issued and
 * that was told to `commit()` lands.
 */
function tearablePage() {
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

/** The store as the next page load finds it. */
async function reopen(page: ReturnType<typeof tearablePage>, indexedDB: IDBFactory): Promise<DeviceStore> {
  // Let the torn-down page's committed transactions finish.
  await new Promise((resolve) => setTimeout(resolve, 20));
  page.load();
  return openDeviceStore({ account, indexedDB, IDBKeyRange, writeDelayMs: 0 });
}

describe("an edit made just before the page goes away", () => {
  let page: ReturnType<typeof tearablePage>;
  /** The torn-down pages' stores: their timers would outlive the test, so they are closed once it is over. */
  const leftBehind: DeviceStore[] = [];
  async function openPage(indexedDB: IDBFactory) {
    const store = await openDeviceStore({ account, indexedDB, IDBKeyRange });
    leftBehind.push(store);
    return store;
  }
  beforeEach(() => {
    page = tearablePage();
    // A torn-down page whose write was aborted says so as it retries; that page is gone, so nobody hears it.
    const error = console.error;
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      if (args[0] !== "Saving to this device failed; retrying") error(...args);
    });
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

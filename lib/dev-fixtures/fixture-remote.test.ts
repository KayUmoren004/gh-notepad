import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { openDeviceStore, type DeviceStore } from "@/lib/device-store";
import { createSyncEngine } from "@/lib/sync-engine";
import { createFixtureRemote, uiState, type UiStateName } from ".";

/** The fixture's member is the device account it is opened under, as a signed-in member's notebook is theirs. */
const memberOf = (state: UiStateName) => `dev-${state}`;
const now = Date.parse("2026-12-19T12:00:00Z");

/** A device signed in to a fixture state: the real store and sync engine, the fixture standing in for GitHub. */
async function deviceOn(state: UiStateName): Promise<{ store: DeviceStore; remote: ReturnType<typeof createFixtureRemote> }> {
  const remote = createFixtureRemote(uiState(state, { member: memberOf(state), now }));
  const store = await openDeviceStore({ account: { id: -1, login: memberOf(state) }, indexedDB: new IDBFactory(), IDBKeyRange });
  const engine = createSyncEngine({ store, remote });
  await engine.sync();
  return { store, remote };
}

const live = (store: DeviceStore) => [...store.getState().notes.values()].filter((note) => note.trashed === null);
const trashed = (store: DeviceStore) => [...store.getState().notes.values()].filter((note) => note.trashed !== null);

describe("fixture states, synced through the real device store", () => {
  it("Empty has no notes, only the personal notebook", async () => {
    const { store } = await deviceOn("empty");
    expect(store.getState().notes.size).toBe(0);
    expect([...store.getState().notebooks.keys()]).toEqual([store.personalNotebook]);
  });

  it("One has exactly one note, with one version", async () => {
    const { store, remote } = await deviceOn("one");
    const notes = live(store);
    expect(notes).toHaveLength(1);
    const notebook = store.getState().notebooks.get(store.personalNotebook)!;
    const ref = { owner: notebook.owner, repo: notebook.repo, branch: notebook.branch! };
    expect(await remote.versions(ref, notes[0].path)).toHaveLength(1);
  });

  it("1,000 notes has a thousand notes", async () => {
    const { store } = await deviceOn("thousand");
    expect(live(store)).toHaveLength(1000);
  });

  it("Worst case brings long, unbreakable, emoji and non-Latin titles, a shared notebook and the Trash", async () => {
    const { store } = await deviceOn("worst");
    const titles = live(store).map((note) => note.title);
    expect(titles.some((title) => new TextEncoder().encode(title).length > 150)).toBe(true);
    expect(titles.some((title) => /\p{Script=Arabic}/u.test(title))).toBe(true);
    expect(titles.some((title) => /\p{Script=Han}/u.test(title))).toBe(true);
    expect(titles.some((title) => /\p{Extended_Pictographic}/u.test(title))).toBe(true);
    expect(titles).toContain("x");
    expect(live(store).some((note) => note.tags.length >= 12)).toBe(true);
    expect(live(store).some((note) => note.folder.split("/").length >= 10)).toBe(true);
    expect(trashed(store).length).toBeGreaterThan(0);
    expect(store.getState().notebooks.size).toBe(2);
  });

  it("Demo reads like a real notebook: folders, tags, a note in the Trash", async () => {
    const { store } = await deviceOn("demo");
    expect(live(store).length).toBeGreaterThan(5);
    expect(live(store).some((note) => note.folder !== "")).toBe(true);
    expect(live(store).some((note) => note.tags.length > 0)).toBe(true);
    expect(trashed(store)).toHaveLength(1);
  });
});

describe("the fixture remote", () => {
  it("keeps what the device pushes, as a new version of the note", async () => {
    const { store, remote } = await deviceOn("one");
    const [note] = live(store);
    store.editBody(note.id, "Edited on the device.\n");
    const engine = createSyncEngine({ store, remote });
    await engine.sync();

    const notebook = store.getState().notebooks.get(store.personalNotebook)!;
    const ref = { owner: notebook.owner, repo: notebook.repo, branch: notebook.branch! };
    const versions = await remote.versions(ref, store.note(note.id)!.path);
    expect(versions).toHaveLength(2);
    expect(versions[0].author).toBe(memberOf("one"));
    expect(await remote.fileAt(ref, versions[0].commit, versions[0].path)).toContain("Edited on the device.");
    expect(await remote.fileAt(ref, versions[1].commit, versions[1].path)).not.toContain("Edited on the device.");
  });

  it("lists the worst case's history: many versions across years, newest first", async () => {
    const { store, remote } = await deviceOn("worst");
    const notebook = store.getState().notebooks.get(store.personalNotebook)!;
    const ref = { owner: notebook.owner, repo: notebook.repo, branch: notebook.branch! };
    const longest = live(store).reduce((a, b) => (a.title.length > b.title.length ? a : b));
    const versions = await remote.versions(ref, longest.path);
    expect(versions.length).toBeGreaterThanOrEqual(50);
    const dates = versions.map((version) => Date.parse(version.date));
    expect(dates).toEqual([...dates].sort((a, b) => b - a));
    expect(versions.some((version) => version.message === "")).toBe(true);
    expect(versions.some((version) => version.author.length === 39)).toBe(true);
  });
});

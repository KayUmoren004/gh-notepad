import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newShareId } from "@/lib/share";
import { readSharedNote } from "@/lib/share/server";
import { createMemoryShareStore, ShareStoreConflict, type ShareStore } from "@/lib/share-store";
import { createWorld, type Device, type World } from "@/test/devices";
import { SHARED_NOTEBOOK } from "@/test/fake-github";

const member = "octo-member";
const notebook = `/api/notebooks/${member}/my-notes`;

/** A note in the member's notebook, synced, carrying share id `share`. */
async function sharedNote(laptop: Device, title: string, share: string): Promise<string> {
  const id = laptop.store.createNote();
  laptop.store.rename(id, title);
  laptop.store.editBody(id, "# Hello\n\nThere.\n");
  laptop.store.setShare(id, share);
  await laptop.sync();
  return id;
}

const publish = (world: World, path: string, id: string, as?: Device, headers?: Record<string, string>) =>
  world.callApi(`${notebook}/share`, { method: "POST", as, headers, body: { branch: "main", path, id } });

const takeDown = (world: World, id: string, as?: Device, headers?: Record<string, string>) =>
  world.callApi(`${notebook}/share`, { method: "DELETE", as, headers, body: { id } });

const stop = (world: World, id: string, as: Device, at = notebook) =>
  world.callApi(`${at}/share`, { method: "DELETE", as, body: { id, forGood: true } });

/** The note published under `id`, as the public page reads it. */
const publishedNote = (world: World, id: string) => readSharedNote(world.shareStore, id);

describe("the share routes", () => {
  it("say sharing is unavailable on a deployment without a share store, and have nothing to take down there", async () => {
    const world = createWorld({ shareStore: null });
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Trip", share);
    // The note synced, and sync doesn't keep retrying a publish that can't happen here.
    expect(laptop.engine.getStatus().state).toBe("idle");

    const published = await publish(world, "Trip.md", share, laptop);
    expect(published.status).toBe(503);
    expect(await published.json()).toMatchObject({ error: "sharing_unavailable" });
    expect((await takeDown(world, share, laptop)).status).toBe(200);
  });

  it("refuse to publish or take down without a session, before asking GitHub anything", async () => {
    const world = createWorld();
    await (await world.signIn(member)).sync();
    const before = world.github.requests().length;

    expect((await publish(world, "Trip.md", newShareId())).status).toBe(401);
    expect((await takeDown(world, newShareId())).status).toBe(401);
    expect(world.github.requests().slice(before)).toEqual([]);
  });

  it("refuse writes from another site", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const origin = { origin: "https://evil.example" };

    expect((await publish(world, "Trip.md", newShareId(), laptop, origin)).status).toBe(403);
    expect((await takeDown(world, newShareId(), laptop, origin)).status).toBe(403);
  });

  it("publish the note at the notebook's head under its share id and answer with the link", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Trip notes", share);
    // Taken down, as while the note was in the Trash: publishing puts it back up under the same id.
    expect((await takeDown(world, share, laptop)).status).toBe(200);
    expect(await publishedNote(world, share)).toBeNull();

    const response = await publish(world, "Trip notes.md", share, laptop);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: share, url: `https://notes.example/s/${share}` });
    expect(await publishedNote(world, share)).toMatchObject({
      title: "Trip notes",
      html: "<h1>Hello</h1>\n<p>There.</p>\n",
    });
  });

  it("refuse a path that isn't a note, a note the notebook doesn't have, a note that isn't shared, or under another id", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Plain");
    const share = newShareId();
    await sharedNote(laptop, "Shared", share);

    const any = newShareId();
    expect((await publish(world, "../Plain.md", any, laptop)).status).toBe(400);
    expect((await publish(world, "attachments/x.png", any, laptop)).status).toBe(400);
    expect((await publish(world, "Nope.md", any, laptop)).status).toBe(404);
    const unshared = await publish(world, "Plain.md", any, laptop);
    expect(unshared.status).toBe(400);
    expect(await unshared.json()).toMatchObject({ error: "invalid" });
    expect((await publish(world, "Shared.md", "not-a-share-id", laptop)).status).toBe(400);
    expect((await world.callApi(`${notebook}/share`, { method: "POST", as: laptop, body: { branch: "main", path: "Shared.md" } })).status).toBe(400);
    expect((await publish(world, "Shared.md", any, laptop)).status).toBe(400);
    expect(await publishedNote(world, any)).toBeNull();
  });

  it("never let one notebook publish under, take down or stop another's share id", async () => {
    const other = "octo-other";
    const world = createWorld({ members: [member, other] });
    const theirs = await world.signIn(other);
    const share = newShareId();
    const theirNote = theirs.store.createNote();
    theirs.store.rename(theirNote, "Theirs");
    theirs.store.editBody(theirNote, "Their note\n");
    theirs.store.setShare(theirNote, share);
    await theirs.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Theirs" });

    // The member's notebook gets a note carrying the same id (copied in outside the app, say).
    const laptop = await world.signIn(member);
    await sharedNote(laptop, "Mine", share);
    expect(laptop.engine.getStatus().state).toBe("idle");
    // Told apart from a member who can't push, so the device can say whose link it is.
    for (const refused of [await publish(world, "Mine.md", share, laptop), await takeDown(world, share, laptop), await stop(world, share, laptop)]) {
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "other_notebook" });
    }
    expect(await publishedNote(world, share)).toMatchObject({ title: "Theirs", html: "<p>Their note</p>\n" });
  });

  it("never let another notebook stop, or publish under, a share id whose note is in the Trash", async () => {
    const intruder = "octo-intruder";
    const world = createWorld({ members: [member, intruder] });
    const laptop = await world.signIn(member);
    const share = newShareId();
    const id = await sharedNote(laptop, "Menu", share);
    laptop.store.trashNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();

    const theirs = await world.signIn(intruder);
    const decoy = theirs.store.createNote();
    theirs.store.rename(decoy, "Decoy");
    theirs.store.editBody(decoy, "Not the member's menu\n");
    theirs.store.setShare(decoy, share);
    await theirs.sync();
    const at = `/api/notebooks/${intruder}/my-notes`;
    expect((await stop(world, share, theirs, at)).status).toBe(403);
    expect((await world.callApi(`${at}/share`, { method: "POST", as: theirs, body: { branch: "main", path: "Decoy.md", id: share } })).status).toBe(403);
    expect(await publishedNote(world, share)).toBeNull();

    laptop.store.restoreNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Menu", html: "<h1>Hello</h1>\n<p>There.</p>\n" });
  });

  it("take a share link down, and taking it down again is fine", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Taken down", share);
    expect(await publishedNote(world, share)).not.toBeNull();

    expect((await takeDown(world, "not-a-share-id", laptop)).status).toBe(400);
    expect((await takeDown(world, share, laptop)).status).toBe(200);
    expect(await publishedNote(world, share)).toBeNull();
    expect((await takeDown(world, share, laptop)).status).toBe(200);
  });

  it("stop a share link for good: nothing publishes under it again", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Stopped", share);

    expect((await stop(world, share, laptop)).status).toBe(200);
    const again = await publish(world, "Stopped.md", share, laptop);
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({ error: "stopped" });
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("refuse a note in the Trash as not a note", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    const id = await sharedNote(laptop, "Binned", share);
    laptop.store.trashNote(id);
    await laptop.sync();

    const published = await publish(world, ".trash/Binned.md", share, laptop);
    expect(published.status).toBe(400);
    expect(await published.json()).toMatchObject({ error: "invalid", message: "Not a note" });
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("still know a notebook's links after the notebook is renamed on GitHub", async () => {
    const world = createWorld();
    const share = newShareId();
    world.github.addRepo({ owner: member, name: "trips", ...SHARED_NOTEBOOK, files: { "Plan.md": `---\nshare: ${share}\n---\nPlan\n` } });
    const laptop = await world.signIn(member);
    await laptop.sync();
    const at = (repo: string) => `/api/notebooks/${member}/${repo}/share`;
    expect((await world.callApi(at("trips"), { method: "POST", as: laptop, body: { branch: "main", path: "Plan.md", id: share } })).status).toBe(201);

    world.github.renameRepo(member, "trips", "journeys");
    expect((await world.callApi(at("journeys"), { method: "POST", as: laptop, body: { branch: "main", path: "Plan.md", id: share } })).status).toBe(201);
    expect((await world.callApi(at("journeys"), { method: "DELETE", as: laptop, body: { id: share } })).status).toBe(200);
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("refuse to let a member who can only read a notebook take its links down or publish them", async () => {
    const reader = "octo-reader";
    const world = createWorld({ members: [member, reader] });
    const share = newShareId();
    world.github.addRepo({ owner: member, name: "open-book", private: false, ...SHARED_NOTEBOOK, files: { "Plan.md": `---\nshare: ${share}\n---\nPlan\n` } });
    const laptop = await world.signIn(member);
    await laptop.sync();
    const at = `/api/notebooks/${member}/open-book/share`;
    expect((await world.callApi(at, { method: "POST", as: laptop, body: { branch: "main", path: "Plan.md", id: share } })).status).toBe(201);

    const theirs = await world.signIn(reader);
    for (const refused of [
      await world.callApi(at, { method: "DELETE", as: theirs, body: { id: share, forGood: true } }),
      await world.callApi(at, { method: "POST", as: theirs, body: { branch: "main", path: "Plan.md", id: share } }),
    ]) {
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "forbidden" });
    }
    expect(await publishedNote(world, share)).toMatchObject({ title: "Plan" });
  });
});

describe("the share routes against the share store", () => {
  /** A memory store whose writes of a share record go through `onRecordWrite` first. */
  function recordWritesThrough(onRecordWrite: (write: () => Promise<string>) => Promise<string>): ShareStore {
    const store = createMemoryShareStore();
    return {
      ...store,
      write: (key, file, condition) => {
        const write = () => store.write(key, file, condition);
        return key.endsWith("/share.json") ? onRecordWrite(write) : write();
      },
    };
  }

  it("never bring a taken-down link back with a publish that read the record before, though the record's fields come back the same", async () => {
    // Versions that are the hash of the bytes, as a store with content-derived ETags gives.
    const store = createMemoryShareStore();
    const versions = new Map<string, string>();
    const hashed: ShareStore = {
      read: async (key) => {
        const file = await store.read(key);
        return file && { ...file, version: versions.get(key) ?? "" };
      },
      write: async (key, file, condition = {}) => {
        if (condition.ifVersion !== undefined && condition.ifVersion !== (versions.get(key) ?? null)) throw new ShareStoreConflict(key);
        await store.write(key, file);
        const version = createHash("sha256").update(file.bytes).digest("hex");
        versions.set(key, version);
        return version;
      },
      delete: async (keys) => {
        for (const key of keys) versions.delete(key);
        await store.delete(keys);
      },
    };
    const world = createWorld({ shareStore: hashed });
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Menu", share);
    expect((await takeDown(world, share, laptop)).status).toBe(200);

    // A publish reads the taken-down record, then waits on the note; meanwhile the link goes up and down again.
    const reading = world.holdGitHub((request) => request.method === "GET" && request.url.includes("/git/blobs/"));
    const late = publish(world, "Menu.md", share, laptop);
    await reading.reached;
    expect((await publish(world, "Menu.md", share, laptop)).status).toBe(201);
    expect((await takeDown(world, share, laptop)).status).toBe(200);
    reading.release();

    const answer = await late;
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ error: "taken_down" });
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("publish when the store's client retried a switch whose answer was lost: the record names the new copy", async () => {
    let lost = 0;
    const world = createWorld({
      shareStore: recordWritesThrough(async (write) => {
        const version = await write();
        // Every switch after the note's first publish lands, but its answer is lost; the client's retry is refused.
        if (++lost >= 2) throw new ShareStoreConflict("share.json");
        return version;
      }),
    });
    const laptop = await world.signIn(member);
    const share = newShareId();
    const id = await sharedNote(laptop, "Menu", share);
    laptop.store.editBody(id, "Menu, revised\n");
    await laptop.sync();

    expect(laptop.engine.getStatus().state).toBe("idle");
    expect(await publishedNote(world, share)).toMatchObject({ html: "<p>Menu, revised</p>\n" });
  });

  it("publish again when the record vanished under a switch (removed from the store by hand): the copy is served", async () => {
    const store = createMemoryShareStore();
    let vanish = false;
    const world = createWorld({
      shareStore: {
        ...store,
        write: async (key, file, condition) => {
          if (vanish && key.endsWith("/share.json") && condition?.ifVersion) {
            vanish = false;
            await store.delete([key]);
          }
          return store.write(key, file, condition);
        },
      },
    });
    const laptop = await world.signIn(member);
    const share = newShareId();
    const id = await sharedNote(laptop, "Menu", share);
    laptop.store.editBody(id, "Menu, revised\n");
    await laptop.sync();

    vanish = true;
    expect((await publish(world, "Menu.md", share, laptop)).status).toBe(201);
    expect(await publishedNote(world, share)).toMatchObject({ html: "<p>Menu, revised</p>\n" });
  });

  it("publish again after losing a race to another publish, and give up with a 502 after losing every time", async () => {
    const store = createMemoryShareStore();
    let races = 0;
    const world = createWorld({
      shareStore: {
        ...store,
        write: async (key, file, condition) => {
          // Another publish switches the record just before this one's conditional switch.
          if (key.endsWith("/share.json") && condition?.ifVersion && races > 0) {
            races--;
            const current = await store.read(key);
            if (current) await store.write(key, current);
          }
          return store.write(key, file, condition);
        },
      },
    });
    const laptop = await world.signIn(member);
    const share = newShareId();
    const id = await sharedNote(laptop, "Menu", share);
    laptop.store.editBody(id, "Menu, revised\n");
    await laptop.sync();

    races = 1;
    expect((await publish(world, "Menu.md", share, laptop)).status).toBe(201);
    expect(await publishedNote(world, share)).toMatchObject({ html: "<p>Menu, revised</p>\n" });

    races = 3;
    const lost = await publish(world, "Menu.md", share, laptop);
    expect(lost.status).toBe(502);
    expect(await lost.json()).toMatchObject({ error: "share_store_unavailable" });
    // What the other publishes left is still served.
    expect(await publishedNote(world, share)).toMatchObject({ html: "<p>Menu, revised</p>\n" });
  });

  it("treat a share record that can't be read as stopped: nothing served, nothing published, and stopping it is done", async () => {
    const store = createMemoryShareStore();
    const world = createWorld({ shareStore: store });
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Menu", share);
    await store.write(`${share}/share.json`, { contentType: "application/json", bytes: new TextEncoder().encode("{not json") });

    expect(await publishedNote(world, share)).toBeNull();
    const again = await publish(world, "Menu.md", share, laptop);
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({ error: "stopped" });
    expect((await takeDown(world, share, laptop)).status).toBe(200);
    expect((await stop(world, share, laptop)).status).toBe(200);
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("serve nothing for a record that names a copy but isn't published", async () => {
    const store = createMemoryShareStore();
    const world = createWorld({ shareStore: store });
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(laptop, "Menu", share);
    const record = JSON.parse(new TextDecoder().decode((await store.read(`${share}/share.json`))?.bytes)) as Record<string, unknown>;
    await store.write(`${share}/share.json`, { contentType: "application/json", bytes: new TextEncoder().encode(JSON.stringify({ ...record, state: "taken-down" })) });

    expect(await publishedNote(world, share)).toBeNull();
  });
});

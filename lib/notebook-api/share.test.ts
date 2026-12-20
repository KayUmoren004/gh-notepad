import { describe, expect, it } from "vitest";
import { newShareId, SHARE_NOTE_FILE } from "@/lib/share";
import { createWorld, type Device, type World } from "@/test/devices";

const member = "octo-member";
const notebook = `/api/notebooks/${member}/my-notes`;

/** A note in the member's notebook, synced, carrying share id `share`. */
async function sharedNote(world: World, laptop: Device, title: string, share: string): Promise<string> {
  const id = laptop.store.createNote();
  laptop.store.rename(id, title);
  laptop.store.editBody(id, "# Hello\n\nThere.\n");
  laptop.store.setShare(id, share);
  await laptop.sync();
  return id;
}

const publish = (world: World, path: string, id: string, as?: Device, headers?: Record<string, string>) =>
  world.callApi(`${notebook}/share`, { method: "POST", as, headers, body: { branch: "main", path, id } });

const revoke = (world: World, id: string, as?: Device, headers?: Record<string, string>) =>
  world.callApi(`${notebook}/share`, { method: "DELETE", as, headers, body: { id } });

describe("the share routes", () => {
  it("say sharing is unavailable on a deployment without a share store, and have nothing to take down there", async () => {
    const world = createWorld({ shareStore: null });
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(world, laptop, "Trip", share);
    // The note synced, and sync doesn't keep retrying a publish that can't happen here.
    expect(laptop.engine.getStatus().state).toBe("idle");

    const published = await publish(world, "Trip.md", share, laptop);
    expect(published.status).toBe(503);
    expect(await published.json()).toMatchObject({ error: "sharing_unavailable" });
    expect((await revoke(world, share, laptop)).status).toBe(200);
  });

  it("refuse to publish or revoke without a session, before asking GitHub anything", async () => {
    const world = createWorld();
    await (await world.signIn(member)).sync();
    const before = world.github.requests().length;

    expect((await publish(world, "Trip.md", newShareId())).status).toBe(401);
    expect((await revoke(world, newShareId())).status).toBe(401);
    expect(world.github.requests().slice(before)).toEqual([]);
  });

  it("refuse writes from another site", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const origin = { origin: "https://evil.example" };

    expect((await publish(world, "Trip.md", newShareId(), laptop, origin)).status).toBe(403);
    expect((await revoke(world, newShareId(), laptop, origin)).status).toBe(403);
  });

  it("publish the note at the notebook's head under its share id and answer with the link", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(world, laptop, "Trip notes", share);
    await world.shareStore.delete(share);

    const response = await publish(world, "Trip notes.md", share, laptop);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: share, url: `https://notes.example/s/${share}` });
    const copy = await world.shareStore.get(share, SHARE_NOTE_FILE);
    expect(JSON.parse(new TextDecoder().decode(copy?.bytes))).toMatchObject({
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
    await sharedNote(world, laptop, "Shared", share);

    const any = newShareId();
    expect((await publish(world, "../Plain.md", any, laptop)).status).toBe(400);
    expect((await publish(world, "attachments/x.png", any, laptop)).status).toBe(400);
    expect((await publish(world, "Nope.md", any, laptop)).status).toBe(404);
    const unshared = await publish(world, "Plain.md", any, laptop);
    expect(unshared.status).toBe(400);
    expect(await unshared.json()).toMatchObject({ error: "invalid" });
    expect((await publish(world, "Shared.md", "not-a-share-id", laptop)).status).toBe(400);
    expect((await publish(world, "Shared.md", any, laptop)).status).toBe(400);
    expect(await world.shareStore.get(any, SHARE_NOTE_FILE)).toBeNull();
  });

  it("never let one notebook replace or revoke another's copy", async () => {
    const world = createWorld({ members: [member, "octo-other"] });
    const laptop = await world.signIn(member);
    const share = newShareId();
    const copy = JSON.stringify({ title: "Theirs", html: "<p>Theirs</p>\n", updated: null, notebook: "octo-other/my-notes" });
    await world.shareStore.put(share, [{ path: SHARE_NOTE_FILE, contentType: "application/json", bytes: new TextEncoder().encode(copy) }]);
    await sharedNote(world, laptop, "Mine", share).catch(() => undefined);

    expect((await publish(world, "Mine.md", share, laptop)).status).toBe(403);
    expect((await revoke(world, share, laptop)).status).toBe(403);
    expect(new TextDecoder().decode((await world.shareStore.get(share, SHARE_NOTE_FILE))?.bytes)).toBe(copy);
  });

  it("revoke a share link, and revoking it again is fine", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const share = newShareId();
    await sharedNote(world, laptop, "Revoked", share);
    expect(await world.shareStore.get(share, SHARE_NOTE_FILE)).not.toBeNull();

    expect((await revoke(world, "not-a-share-id", laptop)).status).toBe(400);
    expect((await revoke(world, share, laptop)).status).toBe(200);
    expect(await world.shareStore.get(share, SHARE_NOTE_FILE)).toBeNull();
    expect((await revoke(world, share, laptop)).status).toBe(200);
  });
});

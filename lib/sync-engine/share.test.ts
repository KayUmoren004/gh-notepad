import { describe, expect, it } from "vitest";
import { readNote, TRASH_RETENTION_MS } from "@/lib/notebook-format";
import { newShareId, SHARE_NOTE_FILE } from "@/lib/share";
import { createMemoryShareStore, type ShareStore } from "@/lib/share-store";
import type { Timers } from "@/lib/sync-engine";
import { createWorld, type Device, type World } from "@/test/devices";

const DAY = 24 * 60 * 60 * 1000;

const member = "octo-member";
const notebook = "my-notes";

/** Bytes that are not valid UTF-8, so a text round trip would corrupt them. */
const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x01]);

/** The published note, as the public page reads it. */
async function publishedNote(world: World, id: string): Promise<{ title: string; html: string } | null> {
  const file = await world.shareStore.get(id, SHARE_NOTE_FILE);
  return file ? (JSON.parse(new TextDecoder().decode(file.bytes)) as { title: string; html: string }) : null;
}

/** A store whose first write fails, as a Blob outage would. */
function failingOnce(): ShareStore {
  const store = createMemoryShareStore();
  let failed = false;
  return {
    ...store,
    put: async (id, files) => {
      if (!failed) {
        failed = true;
        throw new Error("The share store is down");
      }
      return store.put(id, files);
    },
  };
}

describe("share links in sync", () => {
  it("publishes a note when its share id lands, and updates the copy with each sync that changes the note", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Trip notes");
    laptop.store.editBody(id, "# Day one\n\nSunny.\n");
    const other = laptop.store.createNote();
    laptop.store.rename(other, "Private");
    laptop.store.editBody(other, "Secret plans\n");
    await laptop.sync();

    const share = newShareId();
    expect(await publishedNote(world, share)).toBeNull();
    laptop.store.setShare(id, share);
    expect(laptop.store.note(id)).toMatchObject({ share, synced: false });
    await laptop.sync();

    expect(readNote(world.github.files(member, notebook)["Trip notes.md"]).share).toBe(share);
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });
    expect(await publishedNote(world, share)).toMatchObject({ title: "Trip notes", html: "<h1>Day one</h1>\n<p>Sunny.</p>\n" });

    laptop.store.editBody(id, "# Day one\n\nSunny.\n\n# Day two\n\nRain.\n");
    await laptop.sync();
    expect((await publishedNote(world, share))?.html).toContain("<h1>Day two</h1>");

    // The link rides on the note through a rename.
    laptop.store.rename(id, "Trip notes, revised");
    await laptop.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Trip notes, revised" });
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });

    // The copy holds this note and nothing else: no other note, no frontmatter, no app URL.
    const copy = new TextDecoder().decode((await world.shareStore.get(share, SHARE_NOTE_FILE))?.bytes);
    expect(copy).not.toContain("Secret plans");
    expect(copy).not.toContain(id);
    expect(copy).not.toMatch(/tags|created|share:/);
    expect(copy).not.toContain("/api/");
  });

  it("copies the attachments the note shows into the published copy, never linking them through the app", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Postcard");
    const link = laptop.store.addAttachment(laptop.store.personalNotebook, { type: "image/png", bytes: new Blob([pngBytes], { type: "image/png" }) });
    laptop.store.editBody(id, `Wish you were here\n\n![Beach](${link})\n`);
    const share = newShareId();
    laptop.store.setShare(id, share);
    await laptop.sync();

    const path = link.slice(1);
    const copied = await world.shareStore.get(share, path);
    expect(copied).toMatchObject({ contentType: "image/png" });
    expect([...(copied?.bytes ?? [])]).toEqual([...pngBytes]);
    const { html } = (await publishedNote(world, share)) ?? { html: "" };
    expect(html).toContain(`<img src="/s/${share}/${path}" alt="Beach">`);
    expect(html).not.toContain("/api/");
  });

  it("shows a note shared on one device as shared on another, which republishes it when it edits the note", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Agenda");
    laptop.store.editBody(id, "Item one\n");
    const share = newShareId();
    laptop.store.setShare(id, share);
    await laptop.sync();

    const phone = await world.signIn(member);
    await phone.sync();
    expect(phone.store.note(id)).toMatchObject({ title: "Agenda", share });

    phone.store.editBody(id, "Item one\nItem two\n");
    await phone.sync();
    expect((await publishedNote(world, share))?.html).toContain("Item two");
  });

  it("republishes a shared note when a pull brings an edit made on github.com", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { share } = await publishedFrom(laptop, "Recipe");
    const file = world.github.files(member, notebook)["Recipe.md"];
    world.github.commitFiles(member, notebook, {
      message: "Edit Recipe on github.com",
      files: { "Recipe.md": file.replace("Recipe, for everyone", "Recipe, edited on github.com") },
    });

    await laptop.sync();
    expect((await publishedNote(world, share))?.html).toContain("Recipe, edited on github.com");
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("reports a publish that failed and does it with the next sync", async () => {
    const world = createWorld({ shareStore: failingOnce() });
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Flaky");
    laptop.store.editBody(id, "Hello\n");
    const share = newShareId();
    laptop.store.setShare(id, share);

    await expect(laptop.sync()).rejects.toThrow();
    expect(laptop.engine.getStatus().state).not.toBe("idle");
    // The note itself landed: only the publishing is outstanding.
    expect(readNote(world.github.files(member, notebook)["Flaky.md"]).share).toBe(share);
    expect(await publishedNote(world, share)).toBeNull();

    await laptop.sync();
    expect((await publishedNote(world, share))?.html).toContain("Hello");
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("stops sharing: the copy goes, then the frontmatter field goes with the next sync", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Ephemeral");
    laptop.store.editBody(id, "Gone soon\n");
    const share = newShareId();
    laptop.store.setShare(id, share);
    await laptop.sync();
    expect(await publishedNote(world, share)).not.toBeNull();

    const revoked = await world.callApi(`/api/notebooks/${member}/${notebook}/share`, {
      method: "DELETE",
      as: laptop,
      body: { id: share },
    });
    expect(revoked.status).toBe(200);
    laptop.store.setShare(id, null);
    expect(laptop.store.note(id)).toMatchObject({ share: null });
    await laptop.sync();

    expect(await publishedNote(world, share)).toBeNull();
    const file = world.github.files(member, notebook)["Ephemeral.md"];
    expect(readNote(file)).toMatchObject({ share: null, body: "Gone soon\n" });
    expect(file).not.toContain("share");
  });
});

/** A clock the test moves: the engine's `now`, so the Trash's purge can be driven thirty days on. */
function clock(start = Date.now()): Timers & { advance: (ms: number) => void } {
  let now = start;
  return {
    now: () => now,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    advance: (ms) => {
      now += ms;
    },
  };
}

/** A note shared and published from `device`. */
async function publishedFrom(device: Device, title: string): Promise<{ id: string; share: string }> {
  const id = device.store.createNote();
  device.store.rename(id, title);
  device.store.editBody(id, `${title}, for everyone\n`);
  const share = newShareId();
  device.store.setShare(id, share);
  await device.sync();
  return { id, share };
}

describe("stopping sharing while a sync republishes", () => {
  // The republish reads the note (still carrying the share id) and then each attachment it shows; the member stops
  // sharing while it waits on one of those reads, before or after it has checked whether sharing was stopped.
  it.each([
    { waitsOn: "the note", read: 1 },
    { waitsOn: "an attachment", read: 2 },
  ])("a republish waiting on $waitsOn when the member stops sharing doesn't put the copy back up", async ({ read }) => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const link = laptop.store.addAttachment(laptop.store.personalNotebook, { type: "image/png", bytes: new Blob([pngBytes], { type: "image/png" }) });
    const { id, share } = await publishedFrom(laptop, "Secret recipe");
    laptop.store.editBody(id, `Secret recipe, revised\n\n![Dish](${link})\n`);

    let reads = 0;
    const reading = world.holdGitHub((request) => request.method === "GET" && request.url.includes("/git/blobs/") && ++reads === read);
    const syncing = laptop.sync();
    await reading.reached;
    const revoked = await world.callApi(`/api/notebooks/${member}/${notebook}/share`, {
      method: "DELETE",
      as: laptop,
      body: { id: share, forGood: true },
    });
    expect(revoked.status).toBe(200);
    laptop.store.setShare(id, null);
    reading.release();
    await syncing;
    await laptop.sync();

    expect(await publishedNote(world, share)).toBeNull();
    expect(await world.shareStore.get(share, link.slice(1))).toBeNull();
    expect(readNote(world.github.files(member, notebook)["Secret recipe.md"]).share).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
  });
});

describe("share links of notes that leave", () => {
  it("takes the link down while the note is in the Trash, and puts it back up when the note is restored", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Menu");
    expect(await publishedNote(world, share)).not.toBeNull();

    laptop.store.trashNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();
    // Still shared: the link is the same one when the note comes back.
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });

    laptop.store.restoreNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Menu", html: expect.stringContaining("Menu, for everyone") });
  });

  it("takes the link down when the note is deleted forever", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Draft");

    laptop.store.trashNote(id);
    laptop.store.deleteNoteForever(id);
    await laptop.sync();
    expect(world.github.files(member, notebook)["Draft.md"]).toBeUndefined();
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("takes the links down when the Trash is emptied", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const first = await publishedFrom(laptop, "First");
    const second = await publishedFrom(laptop, "Second");

    laptop.store.trashNote(first.id);
    laptop.store.trashNote(second.id);
    laptop.store.emptyTrash(laptop.store.personalNotebook);
    await laptop.sync();
    expect(await publishedNote(world, first.share)).toBeNull();
    expect(await publishedNote(world, second.share)).toBeNull();
  });

  it("takes a link still up for a trashed note down when the Trash purges it", async () => {
    const world = createWorld();
    const timers = clock();
    const laptop = await world.signIn(member, { timers });
    const { id, share } = await publishedFrom(laptop, "Old");
    const copy = await world.shareStore.get(share, SHARE_NOTE_FILE);
    laptop.store.trashNote(id);
    await laptop.sync();
    // A copy published before trashing took links down is still up.
    if (copy) await world.shareStore.put(share, [copy]);
    expect(await publishedNote(world, share)).not.toBeNull();

    timers.advance(TRASH_RETENTION_MS + DAY);
    await laptop.sync();
    expect(world.github.files(member, notebook)[".trash/Old.md"]).toBeUndefined();
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("takes the link down when another device, or github.com, deletes the note", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { share } = await publishedFrom(laptop, "Elsewhere");
    world.github.commitFiles(member, notebook, { message: "Delete Elsewhere", files: { "Elsewhere.md": null } });

    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("keeps the link up when a pull removes a file whose share id another note still carries", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { share } = await publishedFrom(laptop, "Original");
    // A copy of the file made outside the app, then the original deleted there.
    const text = world.github.files(member, notebook)["Original.md"];
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "Copy.md": text } });
    await laptop.sync();
    world.github.commitFiles(member, notebook, { message: "Delete", files: { "Original.md": null } });

    await laptop.sync();
    expect(await publishedNote(world, share)).not.toBeNull();
  });

  it("leaves the note in the notebook when its link can't be taken down, and does both with the next sync", async () => {
    const store = createMemoryShareStore();
    let down = false;
    const world = createWorld({
      shareStore: {
        ...store,
        delete: async (id) => {
          if (down) throw new Error("The share store is down");
          return store.delete(id);
        },
      },
    });
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Stubborn");

    down = true;
    laptop.store.trashNote(id);
    laptop.store.deleteNoteForever(id);
    await expect(laptop.sync()).rejects.toThrow();
    expect(world.github.files(member, notebook)["Stubborn.md"]).toBeDefined();
    expect(await publishedNote(world, share)).not.toBeNull();

    down = false;
    await laptop.sync();
    expect(world.github.files(member, notebook)["Stubborn.md"]).toBeUndefined();
    expect(await publishedNote(world, share)).toBeNull();
  });
});

describe("share links of notes edited on another device meanwhile", () => {
  /** A note synced to `laptop` and a phone, then edited on the phone without syncing. */
  async function editedOnPhone(world: World, laptop: Device, title: string) {
    const id = laptop.store.createNote();
    laptop.store.rename(id, title);
    laptop.store.editBody(id, `${title}\n\nFirst line\n`);
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();
    phone.store.editBody(id, `${title}\n\nFirst line\nAdded on the phone\n`);
    return { id, phone };
  }

  it("keeps the share link a note was given on another device when its edit merges in", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, phone } = await editedOnPhone(world, laptop, "Plans");

    const share = newShareId();
    laptop.store.setShare(id, share);
    await laptop.sync();
    expect(await publishedNote(world, share)).not.toBeNull();

    await phone.sync();
    await laptop.sync();

    expect(readNote(world.github.files(member, notebook)["Plans.md"])).toMatchObject({ share, body: expect.stringContaining("Added on the phone") });
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });
    expect(phone.store.note(id)).toMatchObject({ share, synced: true });
    expect((await publishedNote(world, share))?.html).toContain("Added on the phone");
  });

  it("keeps a link stopped on another device stopped when an edit merges in", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Plans");
    laptop.store.editBody(id, "Plans\n\nFirst line\n");
    const share = newShareId();
    laptop.store.setShare(id, share);
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();
    phone.store.editBody(id, "Plans\n\nFirst line\nAdded on the phone\n");

    const revoked = await world.callApi(`/api/notebooks/${member}/${notebook}/share`, { method: "DELETE", as: laptop, body: { id: share, forGood: true } });
    expect(revoked.status).toBe(200);
    laptop.store.setShare(id, null);
    await laptop.sync();

    await phone.sync();
    await laptop.sync();

    expect(readNote(world.github.files(member, notebook)["Plans.md"])).toMatchObject({ share: null, body: expect.stringContaining("Added on the phone") });
    expect(phone.store.note(id)).toMatchObject({ share: null, synced: true });
    expect(laptop.store.note(id)).toMatchObject({ share: null, synced: true });
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("keeps the share link a note was given on another device when its edit conflicts", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, phone } = await editedOnPhone(world, laptop, "Plans");

    const share = newShareId();
    laptop.store.setShare(id, share);
    laptop.store.editBody(id, "Plans\n\nFirst line\nAdded on the laptop\n");
    await laptop.sync();
    await phone.sync();
    await laptop.sync();

    const files = world.github.files(member, notebook);
    expect(readNote(files["Plans.md"])).toMatchObject({ share, body: expect.stringContaining("Added on the phone") });
    expect(readNote(files["Plans (conflict copy).md"])).toMatchObject({ share: null, body: expect.stringContaining("Added on the laptop") });
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });
    expect((await publishedNote(world, share))?.html).toContain("Added on the phone");
  });

  it("keeps the trashed date of a note trashed on another device when its edit conflicts", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, phone } = await editedOnPhone(world, laptop, "Plans");

    laptop.store.editBody(id, "Plans\n\nFirst line\nAdded on the laptop\n");
    laptop.store.trashNote(id);
    await laptop.sync();
    await phone.sync();

    const files = world.github.files(member, notebook);
    expect(readNote(files[".trash/Plans.md"])).toMatchObject({ trashed: expect.any(String), body: expect.stringContaining("Added on the phone") });
  });

  it("keeps the trashed date of a note trashed on another device when an edit merges in, so the Trash purges it", async () => {
    const world = createWorld();
    const timers = clock();
    const laptop = await world.signIn(member, { timers });
    const { id, phone } = await editedOnPhone(world, laptop, "Plans");

    laptop.store.trashNote(id);
    await laptop.sync();
    await phone.sync();

    const trashed = readNote(world.github.files(member, notebook)[".trash/Plans.md"]);
    expect(trashed).toMatchObject({ trashed: expect.any(String), body: expect.stringContaining("Added on the phone") });

    timers.advance(TRASH_RETENTION_MS + DAY);
    await laptop.sync();
    expect(world.github.files(member, notebook)[".trash/Plans.md"]).toBeUndefined();
  });
});

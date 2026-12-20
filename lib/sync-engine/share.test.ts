import { describe, expect, it } from "vitest";
import { readNote, TRASH_RETENTION_MS } from "@/lib/notebook-format";
import { newShareId } from "@/lib/share";
import { readSharedFile, readSharedNote } from "@/lib/share/server";
import { createMemoryShareStore, type ShareStore } from "@/lib/share-store";
import type { Timers } from "@/lib/sync-engine";
import { createWorld, type Device, type World } from "@/test/devices";
import { SHARED_NOTEBOOK } from "@/test/fake-github";

const DAY = 24 * 60 * 60 * 1000;

const member = "octo-member";
const notebook = "my-notes";

/** Bytes that are not valid UTF-8, so a text round trip would corrupt them. */
const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x01]);

/** The published note, as the public page reads it. */
const publishedNote = (world: World, id: string) => readSharedNote(world.shareStore, id);

/** A memory store whose writes fail, as in a Blob outage, while `down` says so. */
function failingStore(): ShareStore & { down: boolean } {
  const store = createMemoryShareStore();
  const failing = {
    ...store,
    down: false,
    write: async (...args: Parameters<ShareStore["write"]>) => {
      if (failing.down) throw new Error("The share store is down");
      return store.write(...args);
    },
  };
  return failing;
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
    const copy = JSON.stringify(await publishedNote(world, share));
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
    const copied = await readSharedFile(world.shareStore, share, path);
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
    const store = failingStore();
    const world = createWorld({ shareStore: store });
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Flaky");
    laptop.store.editBody(id, "Hello\n");
    const share = newShareId();
    laptop.store.setShare(id, share);

    store.down = true;
    await expect(laptop.sync()).rejects.toThrow();
    store.down = false;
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

    await stopSharing(laptop, id);
    expect(laptop.store.note(id)).toMatchObject({ share: null });
    await laptop.sync();

    expect(await publishedNote(world, share)).toBeNull();
    const file = world.github.files(member, notebook)["Ephemeral.md"];
    expect(readNote(file)).toMatchObject({ share: null, body: "Gone soon\n" });
    expect(file).not.toContain("share");
  });

  it("stops sharing a note that carries another notebook's share id: the field goes, their link stays", async () => {
    const other = "octo-other";
    const world = createWorld({ members: [member, other] });
    const theirs = await world.signIn(other);
    const { share } = await publishedFrom(theirs, "Theirs");
    // The member's notebook gets a note carrying the same id (copied in outside the app).
    const laptop = await world.signIn(member);
    await laptop.sync();
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "Copied.md": `---\nshare: ${share}\n---\nCopied\n` } });
    await laptop.sync();
    const id = [...laptop.store.getState().notes.values()].find((note) => note.share === share)?.id ?? "";

    // The dialog says the link wasn't taken down, and names it, so it isn't lost.
    expect(await stopSharing(laptop, id)).toBe("other-notebook");
    expect(laptop.store.note(id)).toMatchObject({ share: null });
    await laptop.sync();
    expect(readNote(world.github.files(member, notebook)["Copied.md"]).share).toBeNull();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Theirs" });
  });

  it("keeps a note shared, and says so, when the member may no longer change the notebook's links", async () => {
    const owner = "octo-owner";
    const world = createWorld({ members: [member, owner] });
    const share = newShareId();
    world.github.addRepo({
      owner,
      name: "open-book",
      private: false,
      ...SHARED_NOTEBOOK,
      collaborators: [member],
      files: { "Plan.md": `---\nshare: ${share}\n---\nPlan\n` },
    });
    const laptop = await world.signIn(member);
    await laptop.sync();
    const published = await world.callApi(`/api/notebooks/${owner}/open-book/share`, {
      method: "POST",
      as: laptop,
      body: { branch: "main", path: "Plan.md", id: share },
    });
    expect(published.status).toBe(201);
    const id = [...laptop.store.getState().notes.values()].find((note) => note.share === share)?.id ?? "";

    // Reduced to reading the notebook (here: a public notebook the member no longer collaborates on).
    world.github.repo(owner, "open-book")?.collaborators.delete(member);
    await expect(stopSharing(laptop, id)).rejects.toMatchObject({ code: "forbidden" });
    expect(laptop.store.note(id)).toMatchObject({ share });
    expect(await publishedNote(world, share)).toMatchObject({ title: "Plan" });
  });

  it("shares a note again after sharing stopped, under a new link", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Again");
    await stopSharing(laptop, id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();

    const again = newShareId();
    laptop.store.setShare(id, again);
    await laptop.sync();
    expect(await publishedNote(world, again)).toMatchObject({ title: "Again" });
    expect(await publishedNote(world, share)).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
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

/** Stops sharing a note as the share dialog does. */
const stopSharing = (device: Device, id: string) => device.engine.stopSharing(id);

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
    await stopSharing(laptop, id);
    reading.release();
    await syncing;
    await laptop.sync();

    expect(await publishedNote(world, share)).toBeNull();
    expect(await readSharedFile(world.shareStore, share, link.slice(1))).toBeNull();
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
    // A republish on the phone lands between the laptop's take-down and its move to the Trash, and the second
    // take-down that would catch it fails, then is forgotten when the laptop's app is reopened.
    const store = failingStore();
    const world = createWorld({ shareStore: store });
    const timers = clock();
    const laptop = await world.signIn(member, { timers });
    const { id, share } = await publishedFrom(laptop, "Old");
    const phone = await world.signIn(member);
    await phone.sync();
    laptop.store.editBody(id, "Old, edited on the laptop\n");
    await laptop.sync();

    laptop.store.trashNote(id);
    const moving = world.holdGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    const trashing = laptop.sync();
    await moving.reached;
    await phone.sync();
    store.down = true;
    moving.release();
    await expect(trashing).rejects.toThrow();
    store.down = false;
    expect(world.github.files(member, notebook)[".trash/Old.md"]).toBeDefined();
    expect(await publishedNote(world, share)).not.toBeNull();
    const reopened = await laptop.reopen();

    timers.advance(TRASH_RETENTION_MS + DAY);
    await reopened.sync();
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
    // A copy of the file made outside the app, then the original deleted there, both before this device pulls.
    const text = world.github.files(member, notebook)["Original.md"];
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "Copy.md": text } });
    world.github.commitFiles(member, notebook, { message: "Delete", files: { "Original.md": null } });

    await laptop.sync();
    expect(readNote(world.github.files(member, notebook)["Copy.md"]).share).toBe(share);
    expect(await publishedNote(world, share)).not.toBeNull();
  });

  it("gives a second note carrying the same share id (a file copied outside the app) no link: one note owns it", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Original");
    const text = world.github.files(member, notebook)["Original.md"];
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "Wiki/Original.md": text } });

    await laptop.sync();
    // The note the device knew as shared keeps the id; the copy goes back without it.
    expect(readNote(world.github.files(member, notebook)["Wiki/Original.md"]).share).toBeNull();
    expect(readNote(world.github.files(member, notebook)["Original.md"]).share).toBe(share);
    const copy = [...laptop.store.getState().notes.values()].find((note) => note.path === "Wiki/Original.md");
    expect(copy).toMatchObject({ share: null, synced: true });

    // Editing the copy publishes nothing under the original's link, and trashing the original takes it down.
    laptop.store.editBody(copy?.id ?? "", "The copy, edited\n");
    await laptop.sync();
    expect((await publishedNote(world, share))?.html).toContain("Original, for everyone");
    laptop.store.trashNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it.each(["Archive/Plan.md", "Plan (private).md", "Plan copy.md", ".trash/Plan.md"])(
    "keeps the link with the note that was shared when a copy at %s sorts before it",
    async (copyPath) => {
      const world = createWorld();
      const laptop = await world.signIn(member);
      const { id, share } = await publishedFrom(laptop, "Plan");
      const text = world.github.files(member, notebook)["Plan.md"];
      world.github.commitFiles(member, notebook, { message: "Copy", files: { [copyPath]: text } });

      await laptop.sync();
      expect(readNote(world.github.files(member, notebook)["Plan.md"]).share).toBe(share);
      expect(readNote(world.github.files(member, notebook)[copyPath]).share).toBeNull();
      expect(laptop.store.note(id)).toMatchObject({ path: "Plan.md", share, synced: true });
      expect(await publishedNote(world, share)).toMatchObject({ title: "Plan" });

      // The copy's later edits are never published under the original's link.
      const copy = [...laptop.store.getState().notes.values()].find((note) => note.path === copyPath);
      laptop.store.editBody(copy?.id ?? "", "Private draft\n");
      await laptop.sync();
      expect((await publishedNote(world, share))?.html).toContain("Plan, for everyone");
      expect(JSON.stringify(await publishedNote(world, share))).not.toContain("Private draft");
    },
  );

  it("gives the link to neither copy on a device that never knew the note as shared: the copy never publishes under it", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { share } = await publishedFrom(laptop, "Plan");
    const text = world.github.files(member, notebook)["Plan.md"];
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "Archive/Plan.md": text } });

    // A new device pulls both before the laptop has seen the copy.
    const phone = await world.signIn(member);
    await phone.sync();
    const files = world.github.files(member, notebook);
    expect(readNote(files["Plan.md"]).share).toBeNull();
    expect(readNote(files["Archive/Plan.md"]).share).toBeNull();
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("keeps a note deleted for good deleted when it and another note both carry the link it had", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Plan");
    // Two notes this device knows as carrying one share id: set directly here. A device has them when it synced a copy
    // made outside the app before one note kept a duplicated share id (commit 4adad1e, "Let one note own a share id
    // when a copied file carries it too"); the copy kept the id then. This setup can go once no such device remains.
    const copy = laptop.store.createNote();
    laptop.store.rename(copy, "Plan copy");
    laptop.store.setShare(copy, share);
    await laptop.sync();
    laptop.store.trashNote(copy);
    await laptop.sync();

    // The laptop deletes the copy for good; the same sync pulls a change made elsewhere, so the pull decides both.
    laptop.store.deleteNoteForever(copy);
    world.github.commitFiles(member, notebook, { message: "Elsewhere", files: { "Elsewhere.md": "Elsewhere\n" } });
    await laptop.sync();

    const files = world.github.files(member, notebook);
    expect(files[".trash/Plan copy.md"]).toBeUndefined();
    expect(files["Plan copy.md"]).toBeUndefined();
    expect(laptop.store.note(copy)).toBeUndefined();
    // Neither note keeps the id (`shareKeepers`), so the link is stopped rather than risk serving the copy.
    expect(readNote(files["Plan.md"]).share).toBeNull();
    expect(laptop.store.note(id)).toMatchObject({ share: null, synced: true });
    expect(await publishedNote(world, share)).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("keeps the link when the note that has it is renamed on github.com while a copy's removal of it is on its way", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "b");
    const text = world.github.files(member, notebook)["b.md"];
    world.github.commitFiles(member, notebook, { message: "Copy", files: { "c.md": text } });

    // The laptop pulls the copy and removes the share id from it; before its push lands, b.md is renamed z.md.
    const pushing = world.holdGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    const syncing = laptop.sync().catch(() => undefined);
    await pushing.reached;
    world.github.commitFiles(member, notebook, { message: "Rename", files: { "b.md": null, "z.md": text } });
    pushing.release();
    await syncing;
    await laptop.sync();
    await laptop.sync();

    const files = world.github.files(member, notebook);
    expect(readNote(files["z.md"]).share).toBe(share);
    expect(readNote(files["c.md"]).share).toBeNull();
    expect(laptop.store.note(id)).toMatchObject({ path: "z.md", share, synced: true });
    expect(await publishedNote(world, share)).toMatchObject({ title: "z" });
  });

  it("leaves the note in the notebook when its link can't be taken down, and does both with the next sync", async () => {
    const store = failingStore();
    const world = createWorld({ shareStore: store });
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Stubborn");

    store.down = true;
    laptop.store.trashNote(id);
    laptop.store.deleteNoteForever(id);
    await expect(laptop.sync()).rejects.toThrow();
    expect(world.github.files(member, notebook)["Stubborn.md"]).toBeDefined();
    expect(await publishedNote(world, share)).not.toBeNull();

    store.down = false;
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

    await stopSharing(laptop, id);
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

describe("a republish in flight on another device when a note leaves", () => {
  /**
   * A shared note on `laptop` and a phone. The laptop edits it; the phone's next sync pulls the edit and republishes
   * the note, held on the note's read while `leave` runs on the laptop (taking the copy down on the way), then let
   * through.
   */
  async function raceRepublish(leave: (laptop: Device, id: string) => Promise<void>) {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Secret");
    const phone = await world.signIn(member);
    await phone.sync();
    laptop.store.editBody(id, "Secret, edited on the laptop\n");
    await laptop.sync();

    // The pull reads the edited note first, then the republish reads it at the notebook's head.
    let reads = 0;
    const reading = world.holdGitHub((request) => request.method === "GET" && request.url.includes("/git/blobs/") && ++reads === 2);
    const syncing = phone.sync();
    await reading.reached;
    await leave(laptop, id);
    reading.release();
    const synced = await syncing.then(
      () => true,
      () => false,
    );
    return { world, laptop, phone, id, share, synced };
  }

  it("doesn't report a republish that lost to the link being taken down as a failed sync", async () => {
    const { phone, synced } = await raceRepublish(async (laptop, id) => {
      laptop.store.trashNote(id);
      await laptop.sync();
    });
    expect(synced).toBe(true);
    expect(phone.engine.getStatus().state).toBe("idle");
  });

  it("keeps the copy of a note moved to the Trash down", async () => {
    const { world, laptop, phone, id, share } = await raceRepublish(async (laptop, id) => {
      laptop.store.trashNote(id);
      await laptop.sync();
    });
    expect(world.github.files(member, notebook)[".trash/Secret.md"]).toBeDefined();
    expect(await publishedNote(world, share)).toBeNull();

    await phone.sync();
    expect(await publishedNote(world, share)).toBeNull();

    // Restored, the note's link comes back up.
    laptop.store.restoreNote(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Secret" });
  });

  it("keeps the copy of a note moved to the Trash down when the republish runs between the take-down and the move", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Secret");
    const phone = await world.signIn(member);
    await phone.sync();
    laptop.store.editBody(id, "Secret, edited on the laptop\n");
    await laptop.sync();

    // The laptop has taken the copy down and is about to move the note; the phone pulls the edit and republishes.
    laptop.store.trashNote(id);
    const moving = world.holdGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    const trashing = laptop.sync();
    await moving.reached;
    expect(await publishedNote(world, share)).toBeNull();
    await phone.sync();
    moving.release();
    await trashing;

    expect(world.github.files(member, notebook)[".trash/Secret.md"]).toBeDefined();
    expect(await publishedNote(world, share)).toBeNull();
    await phone.sync();
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("keeps the copy of a note moved to the Trash down when a stop for its link still waits from a deletion that never landed", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Secret");
    const other = laptop.store.createNote();
    laptop.store.rename(other, "Other");
    laptop.store.trashNote(id);
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();

    // The laptop deletes the trashed note for good, but its commit fails: the stop for its link stays waiting.
    laptop.store.deleteNoteForever(id);
    world.failGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    await expect(laptop.sync()).rejects.toThrow();
    // The phone restores the note meanwhile; the laptop pulls it back, shared, while its own push fails again.
    phone.store.restoreNote(id);
    await phone.sync();
    expect(await publishedNote(world, share)).not.toBeNull();
    laptop.store.editBody(other, "Other, edited\n");
    world.failGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    await expect(laptop.sync()).rejects.toThrow();
    expect(laptop.store.note(id)).toMatchObject({ path: "Secret.md", share });

    // The note is edited on github.com; the laptop trashes it, and the phone pulls the edit and republishes the note
    // between the laptop's take-down and its move.
    const file = world.github.files(member, notebook)["Secret.md"];
    world.github.commitFiles(member, notebook, { message: "Edit", files: { "Secret.md": `${file}Edited on github.com\n` } });
    laptop.store.trashNote(id);
    const moving = world.holdGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    const trashing = laptop.sync();
    await moving.reached;
    expect(await publishedNote(world, share)).toBeNull();
    await phone.sync();
    moving.release();
    await trashing;

    expect(world.github.files(member, notebook)[".trash/Secret.md"]).toBeDefined();
    expect(await publishedNote(world, share)).toBeNull();
  });

  it("leaves the copy of a note restored meanwhile up: a late publish never removes a copy it didn't put up", async () => {
    const { world, phone, share } = await raceRepublish(async (laptop, id) => {
      laptop.store.trashNote(id);
      await laptop.sync();
      laptop.store.restoreNote(id);
      await laptop.sync();
    });
    expect(await publishedNote(world, share)).toMatchObject({ title: "Secret", html: expect.stringContaining("edited on the laptop") });

    await phone.sync();
    expect(await publishedNote(world, share)).toMatchObject({ title: "Secret" });
  });

  it("keeps the copy of a note deleted for good down, for good", async () => {
    const { world, phone, share } = await raceRepublish(async (laptop, id) => {
      laptop.store.trashNote(id);
      laptop.store.deleteNoteForever(id);
      await laptop.sync();
    });
    expect(world.github.files(member, notebook)["Secret.md"]).toBeUndefined();
    expect(world.github.files(member, notebook)[".trash/Secret.md"]).toBeUndefined();
    expect(await publishedNote(world, share)).toBeNull();

    await phone.sync();
    expect(await publishedNote(world, share)).toBeNull();
  });
});

describe("share links of notes that leave while another device edits them", () => {
  it("brings back a note deleted for good on another device without its link", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Draft");
    const phone = await world.signIn(member);
    await phone.sync();
    phone.store.editBody(id, "Draft, still wanted on the phone\n");

    laptop.store.trashNote(id);
    laptop.store.deleteNoteForever(id);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();

    await phone.sync();
    // The phone's edit is kept, as a note of its own: the link stays down.
    expect(readNote(world.github.files(member, notebook)["Draft.md"])).toMatchObject({ share: null, body: "Draft, still wanted on the phone\n" });
    expect(phone.store.note(id)).toMatchObject({ share: null, synced: true });
    expect(await publishedNote(world, share)).toBeNull();
  });
});

describe("share links no note carries any more", () => {
  it("keeps the link of a note restored on another device while this one deleted it for good: the delete loses, the link stays", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Wanted");
    laptop.store.trashNote(id);
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();

    // The laptop deletes the note for good; while its commit is on its way, the phone restores it and syncs.
    laptop.store.deleteNoteForever(id);
    const committing = world.holdGitHub((request) => request.method === "PATCH" && request.url.includes("/git/refs/"));
    const deleting = laptop.sync();
    await committing.reached;
    expect(await publishedNote(world, share)).toBeNull();
    phone.store.restoreNote(id);
    await phone.sync();
    committing.release();
    await deleting;

    // The restore won: the note is back on the laptop, still shared, and its link is up.
    expect(world.github.files(member, notebook)["Wanted.md"]).toBeDefined();
    expect(laptop.store.note(id)).toMatchObject({ share, synced: true });
    expect(await publishedNote(world, share)).toMatchObject({ title: "Wanted" });
    laptop.store.editBody(id, "Wanted, edited after the restore\n");
    await laptop.sync();
    expect((await publishedNote(world, share))?.html).toContain("edited after the restore");
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("stops the link of a note deleted on github.com while this device edited it: the edit comes back unshared", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const { id, share } = await publishedFrom(laptop, "Revived");
    laptop.store.editBody(id, "Revived, still wanted here\n");
    world.github.commitFiles(member, notebook, { message: "Delete Revived", files: { "Revived.md": null } });

    await laptop.sync();
    expect(readNote(world.github.files(member, notebook)["Revived.md"])).toMatchObject({ share: null, body: "Revived, still wanted here\n" });
    expect(await publishedNote(world, share)).toBeNull();

    // Stopped for good: given the same id again, the note isn't published under it.
    laptop.store.setShare(id, share);
    await laptop.sync();
    expect(await publishedNote(world, share)).toBeNull();
    expect(laptop.engine.getStatus().state).toBe("idle");
  });

  it("keeps one link when two devices share the same note at once, and stops the other", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    const id = laptop.store.createNote();
    laptop.store.rename(id, "Twice");
    laptop.store.editBody(id, "Shared twice\n");
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();

    const first = newShareId();
    const second = newShareId();
    laptop.store.setShare(id, first);
    phone.store.setShare(id, second);
    await laptop.sync();
    expect(await publishedNote(world, first)).not.toBeNull();
    await phone.sync();
    await laptop.sync();

    expect(laptop.store.note(id)).toMatchObject({ share: second, synced: true });
    expect(phone.store.note(id)).toMatchObject({ share: second, synced: true });
    expect(await publishedNote(world, second)).not.toBeNull();
    expect(await publishedNote(world, first)).toBeNull();
  });
});

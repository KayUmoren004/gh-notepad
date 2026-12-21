import { describe, expect, it } from "vitest";
import { readNote } from "@/lib/notebook-format";
import { createWorld } from "@/test/devices";

const member = "octo-member";
const notebook = "my-notes";

/** The commit messages the notebook gained since `before` commits, oldest first. */
function messagesSince(world: ReturnType<typeof createWorld>, before: number): string[] {
  const commits = world.github.commits(member, notebook);
  return commits
    .slice(0, commits.length - before)
    .map((commit) => commit.message)
    .reverse();
}

describe("a new note waits for a title before it is pushed", () => {
  it("a new note reaches GitHub in one commit, under the title it was given", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const id = laptop.store.createNote();
    await laptop.sync();
    laptop.store.rename(id, "Groceries");
    await laptop.sync();

    expect(messagesSince(world, before)).toEqual(['Add "Groceries"']);
    expect(Object.keys(world.github.files(member, notebook))).toContain("Groceries.md");
    expect(readNote(world.github.files(member, notebook)["Groceries.md"]).id).toBe(id);
    expect(laptop.store.note(id)).toMatchObject({ title: "Groceries", synced: true });
  });

  it("an untitled empty note is saved on the device at once, but makes no commit", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const id = laptop.store.createNote();
    await laptop.sync();
    await laptop.store.flush();

    expect(messagesSince(world, before)).toEqual([]);
    expect(laptop.store.note(id)).toMatchObject({ title: "Untitled", saved: true, synced: false });
    const reopened = await laptop.reopen();
    expect(reopened.store.note(id)).toMatchObject({ title: "Untitled", body: "" });
  });

  it("a new note given text but no title is pushed with that text, under its untitled name", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const id = laptop.store.createNote();
    laptop.store.editBody(id, "Call the dentist\n");
    await laptop.sync();

    expect(messagesSince(world, before)).toEqual(['Add "Untitled"']);
    expect(readNote(world.github.files(member, notebook)["Untitled.md"])).toMatchObject({ id, body: "Call the dentist\n" });
    expect(laptop.store.note(id)).toMatchObject({ synced: true });
  });

  it("a new note given only tags is pushed too: tags are content", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const id = laptop.store.createNote();
    laptop.store.setTags(id, ["errands"]);
    await laptop.sync();

    expect(messagesSince(world, before)).toEqual(['Add "Untitled"']);
    expect(laptop.store.note(id)).toMatchObject({ synced: true });
  });

  it("an untitled empty note left for another never reaches GitHub, while the other syncs as before", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const left = laptop.store.createNote();
    await laptop.sync();
    const second = laptop.store.createNote();
    laptop.store.rename(second, "Plan");
    await laptop.sync();
    laptop.store.editBody(second, "Step one\n");
    await laptop.sync();

    expect(laptop.store.note(second)).toMatchObject({ title: "Plan", synced: true });
    expect(messagesSince(world, before)).toEqual(['Add "Plan"', 'Update "Plan"']);
    expect(Object.keys(world.github.files(member, notebook)).filter((path) => path.startsWith("Untitled"))).toEqual([]);
    expect(laptop.store.note(left)).toMatchObject({ title: "Untitled", synced: false });
  });

  it("a second untitled note (\"Untitled 2\") waits for its title the same way", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const first = laptop.store.createNote();
    laptop.store.editBody(first, "Kept untitled\n");
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    const id = laptop.store.createNote();
    expect(laptop.store.note(id)?.title).toBe("Untitled 2");
    await laptop.sync();
    laptop.store.rename(id, "Recipes");
    await laptop.sync();

    expect(messagesSince(world, before)).toEqual(['Add "Recipes"']);
  });

  it("a note created offline and titled goes out in one commit on reconnect", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const before = world.github.commits(member, notebook).length;

    laptop.setNetwork("offline");
    const id = laptop.store.createNote();
    await expect(laptop.sync()).rejects.toThrow();
    laptop.store.rename(id, "Flight");
    laptop.setNetwork("online");
    await laptop.sync();

    expect(messagesSince(world, before)).toEqual(['Add "Flight"']);
    expect(laptop.store.note(id)).toMatchObject({ title: "Flight", synced: true });
  });

  it("another device sees the new note only once it is titled", async () => {
    const world = createWorld();
    const laptop = await world.signIn(member);
    await laptop.sync();
    const phone = await world.signIn(member);
    await phone.sync();

    const id = laptop.store.createNote();
    await laptop.sync();
    await phone.sync();
    expect(phone.store.note(id)).toBeUndefined();

    laptop.store.rename(id, "Shared list");
    await laptop.sync();
    await phone.sync();
    expect(phone.store.note(id)).toMatchObject({ title: "Shared list" });
  });
});

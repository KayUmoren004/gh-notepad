import { describe, expect, it } from "vitest";
import { trashItems, type TrashFolderInput, type TrashNoteInput } from ".";

const notebook = "mira/my-notes";

function note(id: string, path: string, trashed: string | null, other = notebook): TrashNoteInput {
  const slash = path.lastIndexOf("/");
  return { id, notebook: other, path, title: path.slice(slash + 1).replace(/\.md$/, ""), trashed };
}

function folder(path: string, trashed: string | null, other = notebook): TrashFolderInput {
  return { notebook: other, path, trashed };
}

describe("trashItems", () => {
  it("lists each trashed note and folder once, newest first, with where it came from", () => {
    const items = trashItems(
      [
        note("plan", ".trash/Garden/Plan.md", "2026-11-10T09:00:00.000Z"),
        note("cedar", ".trash/Projects/Beds/Cedar.md", "2026-11-12T09:00:00.000Z"),
        note("bark", ".trash/Projects/Beds/Mulch/Bark.md", "2026-11-12T09:00:00.000Z"),
        note("kept", "Garden/Kept.md", null),
        note("loose", ".trash/Loose.md", "2026-11-11T09:00:00.000Z"),
      ],
      [
        folder(".trash/Projects/Beds", "2026-11-12T09:00:00.000Z"),
        folder(".trash/Projects/Beds/Mulch", "2026-11-12T09:00:00.000Z"),
        folder("Ideas", null),
      ],
    );

    expect(items).toEqual([
      {
        kind: "folder",
        key: `folder:${notebook}:.trash/Projects/Beds`,
        notebook,
        path: ".trash/Projects/Beds",
        name: "Beds",
        from: "Projects",
        trashed: "2026-11-12T09:00:00.000Z",
        noteCount: 2,
      },
      {
        kind: "note",
        key: "note:loose",
        id: "loose",
        notebook,
        path: ".trash/Loose.md",
        name: "Loose",
        from: "",
        trashed: "2026-11-11T09:00:00.000Z",
      },
      {
        kind: "note",
        key: "note:plan",
        id: "plan",
        notebook,
        path: ".trash/Garden/Plan.md",
        name: "Plan",
        from: "Garden",
        trashed: "2026-11-10T09:00:00.000Z",
      },
    ]);
  });

  it("keeps notebooks apart, and puts items whose date is unknown last", () => {
    const items = trashItems(
      [note("a", ".trash/Same.md", "", "mira/team"), note("b", ".trash/Same.md", "2026-11-10T09:00:00.000Z")],
      [folder(".trash/Empty", "2026-11-09T09:00:00.000Z", "mira/team")],
    );

    expect(items.map((item) => [item.key, item.kind === "folder" ? item.noteCount : undefined])).toEqual([
      ["note:b", undefined],
      ["folder:mira/team:.trash/Empty", 0],
      ["note:a", undefined],
    ]);
  });

  it("is empty when nothing is in the Trash", () => {
    expect(trashItems([note("kept", "Kept.md", null)], [folder("Ideas", null)])).toEqual([]);
  });
});

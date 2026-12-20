import type { AgreedVersion, PullChange, SyncRecord } from "@/lib/device-store";
import { folderOfPath, isTrashPath, notePath, readNote, titleOfPath, uniqueTitle, writeNote } from "@/lib/notebook-format";
import { mergeNote } from "./merge";

/** `readNote`, remembering each text it has read: one pull reads each file's frontmatter several times. */
type Read = (text: string) => ReturnType<typeof readNote>;
function rememberingReads(): Read {
  const byText = new Map<string, ReturnType<typeof readNote>>();
  return (text) => {
    let fields = byText.get(text);
    if (fields === undefined) byText.set(text, (fields = readNote(text)));
    return fields;
  };
}

/** A note file as the notebook has it at the commit being pulled. */
export type RemoteNote = AgreedVersion;

/** A note whose device and notebook versions couldn't be merged: the device's stays, the notebook's becomes a conflict copy. */
export interface ConflictCopy {
  /** The note that kept the device's version. */
  noteId: string;
  /** The new note holding the notebook's version, created next to it. */
  copyId: string;
  path: string;
}

export interface Reconciliation {
  changes: PullChange[];
  conflicts: ConflictCopy[];
}

/**
 * Decides what a pull does to each note on the device. Pure, and applied in
 * the same synchronous step it is computed in, so nothing typed can slip
 * between the decision and the change.
 *
 * - Remote notes are matched to device notes (`matchNotes`): a file still
 *   where the note was agreed to be, with the id it had then, is that note;
 *   otherwise by frontmatter `id` (so a rename elsewhere is followed), falling
 *   back to the path both sides agreed on.
 * - A note with no unsynced changes takes the remote version as it is.
 * - A note with unsynced changes is merged three ways with the remote version
 *   over the version they agreed on (`mergeNote`): edits to different lines
 *   join, and the result goes out with the next push. Where both changed the
 *   same lines, the device's text stays (its frontmatter still merged, so a
 *   share link or trashed date set elsewhere isn't lost) and the remote
 *   version becomes a conflict copy beside it (`<title> (conflict copy)`),
 *   so neither is lost.
 *   It follows a remote rename when the device didn't rename it too; renamed
 *   here while the notebook moved it to the Trash, it stays out of the Trash
 *   and loses the `trashed` date the merge brought.
 * - A note gone from the notebook leaves the device too, unless it has
 *   unsynced changes, which are kept and pushed back as a new note, without
 *   the share link the note had (`share.ts` stops it for good before the pull
 *   is applied, since no note carries its id any more).
 * - A device note whose path a remote note now holds is re-titled ("Title 2").
 * - Two notes carrying one share id (a file copied outside the app): the one
 *   this device already had carrying it keeps it, wherever the copy sorts or
 *   is renamed to; the others come in without it and go back without it, like
 *   a conflict copy, so the link serves and follows one note. A device that
 *   had none of them carrying it, or more than one, takes it out of all of
 *   them (`shareKeepers`): the link is then stopped rather than risk
 *   publishing a copy under it. A note deleted here keeps its deletion either
 *   way.
 * - Two files new to this device carrying one note id (a copy made outside
 *   the app): the first in path order takes the id, the other a fallback id.
 *   On a device that pulls both fresh that can be the copy, so devices may
 *   disagree on which file the id names, and an edit that later follows the
 *   id can land in the copy's file rather than the original's; nothing is
 *   lost.
 */
export function reconcile(
  records: readonly SyncRecord[],
  remote: readonly RemoteNote[],
  ids: {
    /** The id every device gives a file that carries none (see `fallbackNoteId`). */
    fallback: (path: string) => string;
    /** A fresh id, for the rare fallback that is already taken. */
    random: () => string;
  },
): Reconciliation {
  const changes = new Map<string, Extract<PullChange, { device: unknown }> | Extract<PullChange, { remove: true }>>();
  const unmerged: { record: SyncRecord; path: string; remote: RemoteNote }[] = [];
  const read = rememberingReads();
  const pairs = matchNotes(records, remote, read);
  const keepers = shareKeepers(pairs, read);
  /** `text` (the device's text of `file`) without a share id `file` doesn't keep. */
  const unshared = (file: RemoteNote, text: string) => withoutCopiedShare(file, text, keepers, read);
  const matched = new Set(pairs.flatMap(({ record }) => (record ? [record.id] : [])));
  const known = new Set(records.map((record) => record.id));

  for (const { file, record } of pairs) {
    if (!record) {
      const free = (candidate: string) => !known.has(candidate) && !changes.has(candidate);
      const id = read(file.text).id;
      const fallback = ids.fallback(file.path);
      const key = id && free(id) ? id : free(fallback) ? fallback : ids.random();
      changes.set(key, { id: key, base: file, device: { path: file.path, text: unshared(file, file.text) } });
      continue;
    }

    const unchanged = record.base && record.base.sha === file.sha && record.base.path === file.path;
    if (unchanged) {
      // A note deleted here stays deleted: its deletion goes out with the next push.
      const text = unshared(file, record.text);
      if (text !== record.text && !record.deleted) changes.set(record.id, { id: record.id, base: file, device: { path: record.path, text } });
      continue;
    }
    if (!record.dirty) {
      changes.set(record.id, { id: record.id, base: file, device: { path: file.path, text: unshared(file, file.text) } });
    } else {
      const renamedHere = record.base !== null && record.path !== record.base.path;
      const path = renamedHere || record.base === null ? record.path : file.path;
      const merge = record.base ? mergeNote(record.text, record.base.text, file.text) : null;
      let text = merge?.text ?? record.text;
      // Renamed here while the notebook moved it to the Trash, it stays out of the Trash: no date of being trashed either.
      if (!isTrashPath(path) && readNote(text).trashed !== null) text = writeNote(text, { trashed: "" });
      changes.set(record.id, { id: record.id, base: file, device: { path, text: unshared(file, text) } });
      if (merge?.conflict) unmerged.push({ record, path, remote: file });
    }
  }

  for (const record of records) {
    if (matched.has(record.id) || record.base === null) continue;
    if (record.dirty) {
      // Its share link went with the note (stopped for good before this pull applies): the edit comes back without it.
      const text = writeNote(record.text, { share: "" });
      changes.set(record.id, { id: record.id, base: null, device: { path: record.path, text } });
    } else {
      changes.set(record.id, { id: record.id, remove: true });
    }
  }

  const conflicts = conflictCopies(records, changes, unmerged, ids.random);
  const retitled = retitleCollisions(records, changes);
  return { changes: [...changes.values(), ...retitled], conflicts };
}

/** One order for paths, by code units, so every device walks a pull's files alike. */
const byPath = (a: RemoteNote, b: RemoteNote) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * Each remote note of a pull with the device note it is, if any. A file still
 * at the path a note agreed on, carrying the id it carried then, is that note;
 * then, in path order, a file carrying a note's id is that note (renamed
 * elsewhere); only then is a file at a note's agreed path that note, so a new
 * file at the old path of a note renamed elsewhere doesn't take its place.
 * A file with no id is only ever matched by path, in that last step, so it
 * never takes a note that another file now carries the id of.
 * Each note is matched once, so a second file carrying the same id (a copy
 * made outside the app) is a note of its own.
 */
function matchNotes(records: readonly SyncRecord[], remote: readonly RemoteNote[], read: Read) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const byBasePath = new Map(records.flatMap((record) => (record.base ? [[record.base.path, record] as const] : [])));
  const matches = new Map<RemoteNote, SyncRecord>();
  const matched = new Set<SyncRecord>();
  const match = (file: RemoteNote, record: SyncRecord | undefined) => {
    if (!record || matched.has(record) || matches.has(file)) return;
    matches.set(file, record);
    matched.add(record);
  };
  for (const file of remote) {
    const record = byBasePath.get(file.path);
    const id = read(file.text).id;
    if (id && record?.base && read(record.base.text).id === id) match(file, record);
  }
  const sorted = [...remote].sort(byPath);
  for (const file of sorted) {
    const id = read(file.text).id;
    if (id) match(file, byId.get(id));
  }
  for (const file of sorted) match(file, byBasePath.get(file.path));
  return sorted.map((file) => ({ file, record: matches.get(file) }));
}

/**
 * The paths of the remote notes that keep their share id when more than one
 * carries it (a file copied outside the app): the one whose device note
 * already carries it, which every device that knew the note as shared agrees
 * on, wherever the copy sorts. When no device note carries it, or more than
 * one does, none keeps it, so a copy never publishes under a link given out
 * for another note.
 */
function shareKeepers(pairs: readonly { file: RemoteNote; record: SyncRecord | undefined }[], read: Read) {
  const carriers = new Map<string, { path: string; known: boolean }[]>();
  for (const { file, record } of pairs) {
    const share = read(file.text).share;
    if (!share) continue;
    const known = record !== undefined && read(record.text).share === share;
    carriers.set(share, [...(carriers.get(share) ?? []), { path: file.path, known }]);
  }
  const keepers = new Set<string>();
  for (const notes of carriers.values()) {
    const knownCarriers = notes.filter((note) => note.known);
    if (notes.length === 1) keepers.add(notes[0].path);
    else if (knownCarriers.length === 1) keepers.add(knownCarriers[0].path);
  }
  return keepers;
}

/** `text` (the device's text of `file`) without the share id `file` carries, when `file` doesn't keep it (`shareKeepers`). */
function withoutCopiedShare(file: RemoteNote, text: string, keepers: ReadonlySet<string>, read: Read) {
  const share = read(file.text).share;
  if (!share || keepers.has(file.path) || read(text).share !== share) return text;
  return writeNote(text, { share: "" });
}

/** The notes as they will stand once `changes` are applied, by id. */
function outcome(records: readonly SyncRecord[], changes: Map<string, PullChange>) {
  const final = new Map<string, { path: string; text: string; base: AgreedVersion | null }>();
  for (const record of records) final.set(record.id, { path: record.path, text: record.text, base: record.base });
  for (const change of changes.values()) {
    if ("remove" in change) final.delete(change.id);
    else final.set(change.id, { ...change.device, base: change.base });
  }
  return final;
}

/**
 * A conflict copy for each note that couldn't be merged: a new note holding
 * the remote version, titled `<title> (conflict copy)` (de-duplicated like
 * any title) in the note's folder. It has never reached the notebook, so the
 * next push commits it along with the device's version of the note.
 *
 * The copy is a note of its own: it never takes the note's share link (that
 * stays with the note), and it is only trashed where it sits in the Trash,
 * beside the trashed note, when it takes the note's trashed date.
 */
function conflictCopies(
  records: readonly SyncRecord[],
  changes: Map<string, PullChange>,
  unmerged: readonly { record: SyncRecord; path: string; remote: RemoteNote }[],
  newId: () => string,
): ConflictCopy[] {
  const conflicts: ConflictCopy[] = [];
  for (const { record, path, remote } of unmerged) {
    const final = outcome(records, changes);
    const folder = folderOfPath(path);
    const taken = [...final.values()].filter((note) => folderOfPath(note.path) === folder).map((note) => titleOfPath(note.path));
    const copyPath = notePath(folder, uniqueTitle(`${titleOfPath(path)} (conflict copy)`, taken));
    let copyId = newId();
    while (final.has(copyId)) copyId = newId();
    const trashed = isTrashPath(copyPath) ? (readNote(final.get(record.id)?.text ?? "").trashed ?? readNote(remote.text).trashed) : "";
    const text = writeNote(remote.text, { id: copyId, share: "", trashed });
    changes.set(copyId, { id: copyId, base: null, device: { path: copyPath, text } });
    conflicts.push({ noteId: record.id, copyId, path: copyPath });
  }
  return conflicts;
}

/**
 * Paths must stay unique: when a pull brings a note to a path a device-only
 * note (new, or renamed here) also uses, the device-only one is re-titled.
 */
function retitleCollisions(records: readonly SyncRecord[], changes: Map<string, PullChange>): PullChange[] {
  const final = outcome(records, changes);

  const holders = new Map<string, string[]>();
  for (const [id, { path }] of final) {
    const key = path.toLowerCase();
    holders.set(key, [...(holders.get(key) ?? []), id]);
  }

  const retitled: PullChange[] = [];
  for (const ids of holders.values()) {
    if (ids.length < 2) continue;
    // The note the notebook already has at this path keeps it; device-only ones move aside.
    for (const id of ids) {
      const note = final.get(id);
      if (!note || (note.base && note.base.path === note.path)) continue;
      const folder = folderOfPath(note.path);
      const taken = [...final.values()].filter((other) => folderOfPath(other.path) === folder).map((other) => titleOfPath(other.path));
      const path = notePath(folder, uniqueTitle(titleOfPath(note.path), taken));
      final.set(id, { ...note, path });
      changes.delete(id);
      retitled.push({ id, base: note.base, device: { path, text: note.text } });
    }
  }
  return retitled;
}

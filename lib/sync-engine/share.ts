import type { DeviceStore, PullChange, SyncRecord } from "@/lib/device-store";
import { isTrashPath, readNote } from "@/lib/notebook-format";
import { RemoteError, type ApiErrorCode, type NotebookRef, type Remote } from "@/lib/remote";
import type { PushedNote } from "./batches";

/**
 * Keeps share links in step with their notes (ticket #14, ADR 0006):
 *
 * - A note that lands in a commit with a share id in its frontmatter is
 *   republished once the push is done, by the share route, which reads the
 *   note from the notebook's head.
 * - So is a shared note a pull brings changed (edited on github.com, or by
 *   another device), so the link reflects the latest synced edits wherever
 *   they were made. Each device that pulls the change republishes it once.
 * - Before a push or a pull's changes go anywhere, every share id the notes
 *   they touch carried, and that no note carries outside the Trash once they
 *   are made, has its link taken down. If a take-down fails, nothing else
 *   happens and the next sync tries both again, so no public copy outlives
 *   every note that carries its id.
 * - A link that no note carries at all once the change is made (the note was
 *   deleted for good, emptied or purged from the Trash, removed elsewhere,
 *   revived without its link after it was deleted elsewhere, or merged with
 *   the id another device gave it at the same time) is stopped for good. A
 *   pull's removal has already landed, so its link is stopped at once; a
 *   push's is only taken down before the commit, and stopped once the push
 *   has landed and still no note carries the id, because a push that loses
 *   to another device's restore brings the note back. A link a note still
 *   carries in the Trash is only taken down: restoring the note publishes the
 *   same link again.
 * - A trashed note's link is taken down a second time once the move has
 *   landed, which catches a republish another device started between the
 *   first take-down and the move (see `takeDownShare`). It goes by this
 *   device's notes, so it can also take down a link another device restored
 *   meanwhile; this device puts it back up with the sync that pulls the
 *   restore.
 * - A share id that belongs to another notebook (a note copied in from it
 *   outside the app) is that notebook's to publish and take down: it is left
 *   alone here.
 * - Waiting republishes, second take-downs and stops live in memory: a
 *   reload forgets them. A note restored (or a pull-queued republish) whose
 *   sync failed before the reload stays down until the note next changes and
 *   syncs; a second take-down forgotten leaves only the first; a stop
 *   forgotten leaves the link taken down, never served.
 */
export interface ShareLinks {
  /**
   * Stops sharing the note `noteId`: its link for good first, then the share
   * id leaves the note (the next push removes it from the file). A link that
   * isn't this notebook's (a note copied in from another notebook) has
   * nothing of this notebook's to stop: the id just leaves the note. Throws,
   * leaving the note as it was, if the link couldn't be stopped.
   */
  stop: (noteId: string) => Promise<void>;
  /** Notes a commit just landed; the next `afterPush` republishes the shared ones, or takes a trashed one's link down again. */
  landed: (notebook: string, notes: readonly PushedNote[]) => void;
  /** Notes a pull just brought changed from the notebook (`records` as they were before it); the shared ones are republished by the next `afterPush`. */
  pulled: (notebook: string, records: readonly SyncRecord[], changes: readonly PullChange[]) => void;
  /**
   * Once a sync has pushed: takes the links of trashed notes whose move
   * landed down a second time, stops the links a landed push left no note
   * carrying, then republishes every note waiting for it.
   * Whatever failed stays waiting for the next sync, and the first failure is
   * thrown so the sync reports and retries it.
   */
  afterPush: (notebook: string, ref: NotebookRef) => Promise<void>;
  /**
   * Before a push of `records`: takes down the links its notes no longer
   * carry outside the Trash, restorably (`afterPush` stops those no note
   * carries once the push has landed). Throws if one couldn't be.
   */
  beforePush: (notebook: string, ref: NotebookRef, records: readonly SyncRecord[]) => Promise<void>;
  /**
   * Before a pull's `changes` are applied to `records`: takes down the links
   * its notes no longer carry outside the Trash. Throws if one couldn't be;
   * resolves `true` when it waited on the network, so the pull is decided
   * again over what was typed meanwhile.
   */
  beforePull: (
    notebook: string,
    ref: NotebookRef,
    records: readonly SyncRecord[],
    changes: readonly PullChange[],
  ) => Promise<boolean>;
}

/** Whether `error` is the route answering with one of `codes`. */
const failedWith = (error: unknown, ...codes: ApiErrorCode[]) =>
  error instanceof RemoteError && codes.some((code) => code === error.code);

const shareOf = (text: string | undefined) => (text === undefined ? null : readNote(text).share);

/** Runs `action` on each of `items`, even after one fails; then throws the first failure, if any. */
async function forEachThenThrow<T>(items: Iterable<T>, action: (item: T) => Promise<void>) {
  let failure: unknown;
  for (const item of [...items]) {
    try {
      await action(item);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

export function createShareLinks(store: DeviceStore, remote: Remote): ShareLinks {
  /** Note ids waiting to be republished, by notebook. */
  const toRepublish = new Map<string, Set<string>>();
  /** Share ids of trashed notes whose move landed, waiting for their second take-down, by notebook. */
  const takeDownAgain = new Map<string, Set<string>>();
  /** Share ids a push took down because no note would carry them, to stop once it has landed, by notebook. */
  const toStop = new Map<string, Set<string>>();

  function add(map: Map<string, Set<string>>, notebook: string, value: string) {
    let values = map.get(notebook);
    if (!values) map.set(notebook, (values = new Set()));
    values.add(value);
  }

  /** Takes the link under `share` down; one of another notebook's isn't this one's to take down. */
  async function takeDown(ref: NotebookRef, share: string, forGood: boolean) {
    try {
      await remote.takeDownShare(ref, share, { forGood });
    } catch (error) {
      if (!failedWith(error, "forbidden")) throw error;
    }
  }

  /**
   * The share ids in `carried` (those the notes a change touches carried
   * before it) that no note in `after` (every note once it is made) carries
   * outside the Trash: `orphaned` when no note carries it in the Trash either.
   */
  function leaving(carried: Iterable<string | null>, after: Iterable<{ path: string; text: string }>) {
    const live = new Set<string>();
    const trashed = new Set<string>();
    for (const note of after) {
      const share = shareOf(note.text);
      if (share) (isTrashPath(note.path) ? trashed : live).add(share);
    }
    const shares = new Set([...carried].filter((share): share is string => share !== null && !live.has(share)));
    return [...shares].map((share) => ({ share, orphaned: !trashed.has(share) }));
  }

  /** The share ids the notes of `notebook` carry; `live` only those outside the Trash. */
  function carriedIn(notebook: string, { live }: { live: boolean }) {
    const records = store.sync.records(notebook).filter((record) => !(live && (record.deleted || isTrashPath(record.path))));
    return new Set(records.map((record) => shareOf(record.text)));
  }

  /** The second take-downs waiting in `notebook`; one restored meanwhile goes back up with the republishes instead. */
  async function takeDownTrashedAgain(notebook: string, ref: NotebookRef) {
    const shares = takeDownAgain.get(notebook);
    if (!shares || shares.size === 0) return;
    const live = carriedIn(notebook, { live: true });
    await forEachThenThrow(shares, async (share) => {
      if (!live.has(share)) await takeDown(ref, share, false);
      shares.delete(share);
    });
  }

  /**
   * The stops waiting in `notebook` once its push has landed. One a note
   * carries again (the push lost to a restore, and the pull brought the note
   * back) isn't stopped; if a later push leaves it again, that push waits to
   * stop it in turn.
   */
  async function stopLanded(notebook: string, ref: NotebookRef) {
    const shares = toStop.get(notebook);
    if (!shares || shares.size === 0) return;
    const carried = carriedIn(notebook, { live: false });
    await forEachThenThrow(shares, async (share) => {
      if (!carried.has(share)) await takeDown(ref, share, true);
      shares.delete(share);
    });
  }

  async function republishWaiting(notebook: string, ref: NotebookRef) {
    const ids = toRepublish.get(notebook);
    if (!ids || ids.size === 0) return;
    const records = new Map(store.sync.records(notebook).map((record) => [record.id, record]));
    await forEachThenThrow(ids, async (id) => {
      const record = records.get(id);
      // Gone, edited again since (its next push republishes it), no longer shared, or in the Trash (its link
      // was taken down on the way there, and goes back up when it is restored): nothing to publish now.
      const share = record && shareOf(record.text);
      if (!record || record.dirty || isTrashPath(record.path) || !share) {
        ids.delete(id);
        return;
      }
      try {
        await remote.publishShare(ref, record.path, share);
      } catch (error) {
        // Sharing under the id was stopped, or its link taken down, while this sync was on its way (the link stays
        // down; a note moved to the Trash comes in with the next pull), the id is another notebook's (a note copied
        // in from it), or this deployment can't publish share links at all (the share dialog says so): whichever,
        // publishing again won't help.
        if (!failedWith(error, "stopped", "taken_down", "forbidden", "sharing_unavailable")) throw error;
      }
      ids.delete(id);
    });
  }

  return {
    stop: async (noteId) => {
      const note = store.note(noteId);
      if (!note?.share) return;
      const ref = store.notebookRef(note.notebook);
      if (!ref) throw new Error("This notebook hasn't synced yet");
      await takeDown(ref, note.share, true);
      store.setShare(noteId, null);
    },

    landed: (notebook, notes) => {
      for (const note of notes) {
        const share = shareOf(note.text);
        if (!share) continue;
        if (isTrashPath(note.path)) add(takeDownAgain, notebook, share);
        else add(toRepublish, notebook, note.id);
      }
    },

    pulled: (notebook, records, changes) => {
      const byId = new Map(records.map((record) => [record.id, record]));
      for (const change of changes) {
        if ("remove" in change || !change.base) continue;
        // A note new to this device was published by whoever shared it; only a change to one this device knew counts.
        const before = byId.get(change.id)?.base;
        if (!before || (before.sha === change.base.sha && before.path === change.base.path)) continue;
        if (!isTrashPath(change.base.path) && shareOf(change.base.text)) add(toRepublish, notebook, change.id);
      }
    },

    afterPush: (notebook, ref) =>
      forEachThenThrow([takeDownTrashedAgain, stopLanded, republishWaiting], (step) => step(notebook, ref)),

    beforePush: async (notebook, ref, records) => {
      const carried: (string | null)[] = [];
      for (const record of records) {
        if (record.deleted) {
          // In the Trash or not: a copy still up for a trashed note (a publish that raced its move) goes too.
          carried.push(shareOf(record.text), shareOf(record.base?.text));
        } else if (record.dirty && record.base && !isTrashPath(record.base.path)) {
          carried.push(shareOf(record.base.text));
          // Restored before the move lands, it is clean again with nothing to push: it goes back up after this sync.
          if (isTrashPath(record.path) && shareOf(record.text)) add(toRepublish, notebook, record.id);
        }
      }
      // Restorably for now: the push may yet lose to another device that restored the note.
      for (const { share, orphaned } of leaving(carried, records.filter((record) => !record.deleted))) {
        await takeDown(ref, share, false);
        if (orphaned) add(toStop, notebook, share);
      }
    },

    beforePull: async (_notebook, ref, records, changes) => {
      const byId = new Map(records.map((record) => [record.id, record]));
      const after = new Map(records.map((record) => [record.id, { path: record.path, text: record.text }]));
      const carried: (string | null)[] = [];
      for (const change of changes) {
        const record = byId.get(change.id);
        // A note new to this device carried nothing here before.
        if (!record) {
          if (!("remove" in change)) after.set(change.id, change.device);
          continue;
        }
        carried.push(shareOf(record.text), shareOf(record.base?.text));
        if ("remove" in change) {
          after.delete(change.id);
        } else {
          carried.push(shareOf(change.base?.text));
          after.set(change.id, change.device);
        }
      }
      // What a pull removes is already gone from the notebook: a link no note carries any more is stopped at once.
      const shares = leaving(carried, after.values());
      for (const { share, orphaned } of shares) await takeDown(ref, share, orphaned);
      return shares.length > 0;
    },
  };
}

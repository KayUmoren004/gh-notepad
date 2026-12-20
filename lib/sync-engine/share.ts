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
 *   to another device's restore brings the note back. A pull that takes a
 *   copied share id out of every note carrying it (`reconcile`) stops the
 *   link at once too, before that removal is pushed: should this device never
 *   push it, a device that knew the note as shared shows it shared with its
 *   link stopped (README, Known limits). A link a note still
 *   carries in the Trash is only taken down: restoring the note publishes the
 *   same link again.
 * - A trashed note's link is taken down a second time once the move has
 *   landed, which catches a republish another device started between the
 *   first take-down and the move (see `takeDownShare`). It goes by this
 *   device's notes, so it can also take down a link another device restored
 *   meanwhile; this device puts it back up with the sync that pulls the
 *   restore.
 * - A share id that belongs to another notebook (a note copied in from it
 *   outside the app), or a notebook the member can only read, is left alone
 *   here: whoever can edit that notebook keeps its links in step. Only Stop sharing
 *   says so (`stop`).
 * - Waiting republishes, and what waits for a push to land (second
 *   take-downs and stops), live in memory, so a reload forgets them. What
 *   that costs: a republish forgotten leaves the link down (or out of date)
 *   until the note next changes and syncs. A second take-down forgotten
 *   leaves only the first. A stop forgotten usually leaves the link taken
 *   down; but a republish on another device that read the note at head
 *   before the deletion landed can have put it back up after the take-down,
 *   and then it is served, with no note carrying it, until the next pull of
 *   a device that still has the note (which removes it, and so stops the
 *   link).
 */
export interface ShareLinks {
  /**
   * Stops sharing the note `noteId`: its link for good first, then the share
   * id leaves the note (the next push removes it from the file). A link that
   * belongs to another notebook (a note copied in from it) can't be stopped
   * from this one: the id still leaves the note, and the answer is
   * `other-notebook`, so the member is told the link is still up. Throws,
   * leaving the note as it was, if the link couldn't be stopped for any other
   * reason (offline, or a member who can no longer change the notebook).
   */
  stop: (noteId: string) => Promise<StopOutcome>;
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

/** What Stop sharing did (`ShareLinks.stop`): the link stopped, or left up because it belongs to another notebook. */
export type StopOutcome = "stopped" | "other-notebook";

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

/** What `map` keeps for `notebook`, made `empty()` first if it keeps nothing yet. */
function inNotebook<V>(map: Map<string, V>, notebook: string, empty: () => V): V {
  let value = map.get(notebook);
  if (value === undefined) map.set(notebook, (value = empty()));
  return value;
}

/** What waits for a landed push: a trashed note's second take-down, or a stop for a link no note carries. */
type AfterLanding = "take-down" | "stop";

export function createShareLinks(store: DeviceStore, remote: Remote): ShareLinks {
  /** Note ids waiting to be republished, by notebook. */
  const toRepublish = new Map<string, Set<string>>();
  /**
   * Share ids waiting for a landed push, by notebook: a trashed note's second
   * take-down (`take-down`), or a link the push left no note carrying
   * (`stop`, which also covers a take-down).
   */
  const afterLanding = new Map<string, Map<string, AfterLanding>>();

  const republishLater = (notebook: string, noteId: string) => inNotebook(toRepublish, notebook, () => new Set()).add(noteId);
  function afterItLands(notebook: string, share: string, action: AfterLanding) {
    const shares = inNotebook(afterLanding, notebook, () => new Map());
    if (shares.get(share) !== "stop") shares.set(share, action);
  }

  /**
   * Changes the link under `share`, quietly when it isn't this member's to
   * change: an id of another notebook's, or a notebook the member can only
   * read (whoever can push keeps its links in step).
   */
  async function quietly(change: Promise<unknown>) {
    try {
      await change;
    } catch (error) {
      if (!failedWith(error, "other_notebook", "forbidden")) throw error;
    }
  }
  const takeDown = (ref: NotebookRef, share: string) => quietly(remote.takeDownShare(ref, share, { forGood: false }));
  const stopLink = (ref: NotebookRef, share: string) => quietly(remote.takeDownShare(ref, share, { forGood: true }));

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

  /**
   * What waits in `notebook` for its push to land, once it has. A second
   * take-down is skipped for a link a note carries outside the Trash again (it
   * was restored meanwhile, and goes back up with the republishes); a stop for
   * one any note carries again (the push lost to a restore, and the pull
   * brought the note back; if a later push leaves it again, that push waits to
   * stop it in turn), though it is still taken down when no note carries it
   * outside the Trash, as a second take-down would be.
   */
  async function afterLanded(notebook: string, ref: NotebookRef) {
    const shares = afterLanding.get(notebook);
    if (!shares || shares.size === 0) return;
    const live = new Set<string | null>();
    const carried = new Set<string | null>();
    for (const record of store.sync.records(notebook)) {
      const share = shareOf(record.text);
      carried.add(share);
      if (!record.deleted && !isTrashPath(record.path)) live.add(share);
    }
    await forEachThenThrow(shares, async ([share, action]) => {
      if (action === "stop" && !carried.has(share)) await stopLink(ref, share);
      // A stop skipped because a note in the Trash still carries the id still takes the link down.
      else if (!live.has(share)) await takeDown(ref, share);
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
        // in from it), the member can only read the notebook, or this deployment can't publish share links at all (the
        // share dialog says so): whichever, publishing again won't help.
        if (!failedWith(error, "stopped", "taken_down", "other_notebook", "forbidden", "sharing_unavailable")) throw error;
      }
      ids.delete(id);
    });
  }

  return {
    stop: async (noteId) => {
      const note = store.note(noteId);
      if (!note?.share) return "stopped";
      const ref = store.notebookRef(note.notebook);
      if (!ref) throw new Error("This notebook hasn't synced yet");
      let outcome: StopOutcome = "stopped";
      try {
        await remote.takeDownShare(ref, note.share, { forGood: true });
      } catch (error) {
        if (!failedWith(error, "other_notebook")) throw error;
        outcome = "other-notebook";
      }
      store.setShare(noteId, null);
      return outcome;
    },

    landed: (notebook, notes) => {
      for (const note of notes) {
        const share = shareOf(note.text);
        if (!share) continue;
        if (isTrashPath(note.path)) afterItLands(notebook, share, "take-down");
        else republishLater(notebook, note.id);
      }
    },

    pulled: (notebook, records, changes) => {
      const byId = new Map(records.map((record) => [record.id, record]));
      for (const change of changes) {
        if ("remove" in change || !change.base) continue;
        // A note new to this device was published by whoever shared it; only a change to one this device knew counts.
        const before = byId.get(change.id)?.base;
        if (!before || (before.sha === change.base.sha && before.path === change.base.path)) continue;
        if (!isTrashPath(change.base.path) && shareOf(change.base.text)) republishLater(notebook, change.id);
      }
    },

    afterPush: (notebook, ref) =>
      forEachThenThrow([afterLanded, republishWaiting], (step) => step(notebook, ref)),

    beforePush: async (notebook, ref, records) => {
      const carried: (string | null)[] = [];
      for (const record of records) {
        if (record.deleted) {
          // In the Trash or not: a copy still up for a trashed note (a publish that raced its move) goes too.
          carried.push(shareOf(record.text), shareOf(record.base?.text));
        } else if (record.dirty && record.base && !isTrashPath(record.base.path)) {
          carried.push(shareOf(record.base.text));
          // Restored before the move lands, it is clean again with nothing to push: it goes back up after this sync.
          if (isTrashPath(record.path) && shareOf(record.text)) republishLater(notebook, record.id);
        }
      }
      // Restorably for now: the push may yet lose to another device that restored the note.
      for (const { share, orphaned } of leaving(carried, records.filter((record) => !record.deleted))) {
        await takeDown(ref, share);
        if (orphaned) afterItLands(notebook, share, "stop");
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
      for (const { share, orphaned } of shares) await (orphaned ? stopLink(ref, share) : takeDown(ref, share));
      return shares.length > 0;
    },
  };
}

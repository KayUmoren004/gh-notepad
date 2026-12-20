import type { DeviceStore, PullChange, SyncRecord } from "@/lib/device-store";
import { isTrashPath, readNote } from "@/lib/notebook-format";
import { RemoteError, type ApiErrorCode, type NotebookRef, type Remote } from "@/lib/remote";
import type { PushedNote } from "./batches";

/**
 * Keeps share links in step with their notes (ticket #14):
 *
 * - A note that lands in a commit with a share id in its frontmatter has its
 *   published copy replaced once the push is done, by the share route, which
 *   reads the note from the notebook's head.
 * - So does a shared note a pull brings changed (edited on github.com, or by
 *   another device), so the link reflects the latest synced edits wherever
 *   they were made. Each device that pulls the change republishes it once.
 * - A shared note that leaves (moved to the Trash, deleted for good, emptied
 *   or purged from the Trash, or removed in the notebook by another device or
 *   on github.com) has its published copy taken down before the change is
 *   committed or applied: if that fails, nothing else happens and the next
 *   sync tries both again, so a link never outlives its note. A note gone for
 *   good has its link stopped for good (no note carries the id any more), so
 *   nothing publishes under it again. A trashed note keeps its share id, so
 *   restoring it publishes the copy again under the same link; its copy is
 *   taken down a second time once the move has landed, which catches a
 *   republish another device started between the first take-down and the
 *   move (see `revokeShare`).
 * - Waiting republishes and second take-downs live in memory: a reload
 *   forgets them. A note restored (or a pull-queued republish) whose sync
 *   failed before the reload stays down until the note next changes and
 *   syncs; a second take-down forgotten leaves only the first.
 */
export interface ShareLinks {
  /** Notes a commit just landed; the next `republish` republishes the shared ones, or takes a trashed one's copy down again. */
  landed: (notebook: string, notes: readonly PushedNote[]) => void;
  /** Notes a pull just brought changed from the notebook (`records` as they were before it); the shared ones are republished by the next `republish`. */
  pulled: (notebook: string, records: readonly SyncRecord[], changes: readonly PullChange[]) => void;
  /**
   * Republishes every note waiting for it. One that failed stays waiting for
   * the next sync, and the failure is thrown so the sync reports and retries it.
   */
  republish: (notebook: string, ref: NotebookRef) => Promise<void>;
  /** Before a push of `records`: takes down the copies of shared notes it deletes for good or moves to the Trash. Throws if one couldn't be. */
  beforePush: (notebook: string, ref: NotebookRef, records: readonly SyncRecord[]) => Promise<void>;
  /**
   * Before a pull's `changes` are applied to `records`: takes down the copies
   * of shared notes it removes or moves to the Trash. Throws if one couldn't
   * be; resolves `true` when it waited on the network, so the pull is decided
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

/** Share ids the notes outside the Trash still carry, once a change is made: their links stay up. */
function liveShares(notes: Iterable<{ path: string; text: string }>): Set<string> {
  const live = new Set<string>();
  for (const note of notes) {
    const share = isTrashPath(note.path) ? null : shareOf(note.text);
    if (share) live.add(share);
  }
  return live;
}

export function createShareLinks(store: DeviceStore, remote: Remote): ShareLinks {
  /** Note ids waiting to be republished, by notebook. */
  const pending = new Map<string, Set<string>>();
  /** Share ids of trashed notes whose move landed, waiting for their second take-down, by notebook. */
  const trashed = new Map<string, Set<string>>();

  function add(map: Map<string, Set<string>>, notebook: string, value: string) {
    let values = map.get(notebook);
    if (!values) map.set(notebook, (values = new Set()));
    values.add(value);
  }
  const wait = (notebook: string, id: string) => add(pending, notebook, id);

  /**
   * Takes down every copy in `shares`; `forGood` the ones no note carries any more. A copy that belongs to another
   * notebook isn't this one's to take down.
   */
  async function takeDown(ref: NotebookRef, shares: Iterable<string>, forGood: ReadonlySet<string> = new Set()) {
    for (const share of new Set(shares)) {
      try {
        await remote.revokeShare(ref, share, { forGood: forGood.has(share) });
      } catch (error) {
        if (failedWith(error, "forbidden")) continue;
        throw error;
      }
    }
  }

  /** The share ids of `leaving` that no note in `remaining` carries, in the Trash or out of it. */
  function goneForGood(leaving: readonly string[], remaining: Iterable<{ text: string }>): Set<string> {
    const carried = new Set<string>();
    for (const note of remaining) {
      const share = shareOf(note.text);
      if (share) carried.add(share);
    }
    return new Set(leaving.filter((share) => !carried.has(share)));
  }

  return {
    landed: (notebook, notes) => {
      for (const note of notes) {
        const share = readNote(note.text).share;
        if (!share) continue;
        if (isTrashPath(note.path)) add(trashed, notebook, share);
        else wait(notebook, note.id);
      }
    },

    pulled: (notebook, records, changes) => {
      const byId = new Map(records.map((record) => [record.id, record]));
      for (const change of changes) {
        if ("remove" in change || !change.base) continue;
        // A note new to this device was published by whoever shared it; only a change to one this device knew counts.
        const before = byId.get(change.id)?.base;
        if (!before || (before.sha === change.base.sha && before.path === change.base.path)) continue;
        if (!isTrashPath(change.base.path) && shareOf(change.base.text)) wait(notebook, change.id);
      }
    },

    republish: async (notebook, ref) => {
      let failure: unknown;
      const down = trashed.get(notebook);
      if (down && down.size > 0) {
        // Restored again meanwhile, its copy goes back up below instead.
        const live = liveShares(store.sync.records(notebook).filter((record) => !record.deleted));
        for (const share of [...down]) {
          if (live.has(share)) {
            down.delete(share);
            continue;
          }
          try {
            await takeDown(ref, [share]);
            down.delete(share);
          } catch (error) {
            failure ??= error;
          }
        }
      }
      const ids = pending.get(notebook);
      if (!ids || ids.size === 0) {
        if (failure !== undefined) throw failure;
        return;
      }
      const records = new Map(store.sync.records(notebook).map((record) => [record.id, record]));
      for (const id of [...ids]) {
        const record = records.get(id);
        // Gone, edited again since (its next push republishes it), no longer shared, or in the Trash (its copy
        // was taken down on the way there, and goes back up when it is restored): nothing to publish now.
        const share = record && readNote(record.text).share;
        if (!record || record.dirty || isTrashPath(record.path) || !share) {
          ids.delete(id);
          continue;
        }
        try {
          await remote.publishShare(ref, record.path, share);
          ids.delete(id);
        } catch (error) {
          // The member stopped sharing while this sync was on its way (the link stays down), or this deployment
          // can't publish share links at all (the share dialog says so): either way, nothing is left to do.
          if (failedWith(error, "revoked", "sharing_unavailable")) ids.delete(id);
          else failure ??= error;
        }
      }
      if (failure !== undefined) throw failure;
    },

    beforePush: async (notebook, ref, records) => {
      const leaving: string[] = [];
      for (const record of records) {
        if (record.deleted) {
          for (const share of [shareOf(record.text), shareOf(record.base?.text)]) if (share) leaving.push(share);
        } else if (record.dirty && isTrashPath(record.path) && record.base && !isTrashPath(record.base.path)) {
          const share = shareOf(record.text);
          if (!share) continue;
          leaving.push(share);
          // Restored before the move lands, it is clean again with nothing to push: it goes back up after this sync.
          wait(notebook, record.id);
        }
      }
      const remaining = records.filter((record) => !record.deleted);
      const live = liveShares(remaining);
      const down = leaving.filter((share) => !live.has(share));
      await takeDown(ref, down, goneForGood(down, remaining));
    },

    beforePull: async (_notebook, ref, records, changes) => {
      const byId = new Map(records.map((record) => [record.id, record]));
      const final = new Map(records.map((record) => [record.id, { path: record.path, text: record.text }]));
      const leaving: string[] = [];
      for (const change of changes) {
        const record = byId.get(change.id);
        if ("remove" in change) {
          final.delete(change.id);
          const share = shareOf(record?.base?.text) ?? shareOf(record?.text);
          if (share) leaving.push(share);
        } else {
          final.set(change.id, change.device);
          const share = shareOf(change.device.text);
          if (share && isTrashPath(change.device.path) && record && !isTrashPath(record.path)) leaving.push(share);
        }
      }
      const live = liveShares(final.values());
      const down = leaving.filter((share) => !live.has(share));
      if (down.length === 0) return false;
      await takeDown(ref, down, goneForGood(down, final.values()));
      return true;
    },
  };
}

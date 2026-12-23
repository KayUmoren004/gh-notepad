import { isTrashPath, purgeTime } from "@/lib/notebook-format";
import type { NoteRow } from "./database";
import { isDirty, parse, rowKey, type DeviceMemory } from "./memory";
import type { SyncLedger } from "./types";

/**
 * The sync engine's side of the device store (`store.sync`): the records it
 * pushes, with the versions both sides last agreed on, and applying what a
 * pull or a push decided. The UI never calls these. None of it is journalled
 * (`journal.ts`) but dismissing a conflict notice: a lost pull is pulled again.
 */
export function createSyncLedger(memory: DeviceMemory): SyncLedger {
  const { entries, notebooks, attachments, folders, folderMoves, queues } = memory;
  const { publish, schedule, changed, putFolder, dropFolder, deleteTrashed } = memory;

  const ledger: SyncLedger = {
    notebook: (id) => {
      const row = notebooks.get(id);
      return row && { ...row };
    },

    locate: (id, { owner, repo, branch }) => {
      const row = notebooks.get(id);
      if (row && row.owner === owner && row.repo === repo && row.branch === branch) return;
      notebooks.set(id, { id, owner, repo, branch, head: row?.branch === branch ? row.head : null });
      queues.notebooks.put(id);
      publish([], 0, { notebooksChanged: true });
      schedule();
    },

    records: (notebook) =>
      [...entries.values()]
        .filter(({ row }) => row.notebook === notebook)
        .map(({ row }) => ({
          id: row.key,
          path: row.path,
          text: row.text,
          revision: row.revision,
          base: row.base && { ...row.base },
          dirty: !row.deleted && isDirty(row),
          deleted: row.deleted === true,
        })),

    folders: (notebook) =>
      [...folders.values()]
        .filter((row) => row.notebook === notebook)
        .map((row) => ({
          path: row.path,
          base: row.base,
          dirty: !row.deleted && row.base !== row.path,
          trashed: isTrashPath(row.path) ? (row.trashed ?? "") : null,
          deleted: row.deleted === true,
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),

    folderMoves: (notebook) => [...(folderMoves.get(notebook) ?? [])],

    applyPull: (notebook, head, changes, folderChanges = []) => {
      for (const change of folderChanges) {
        if ("remove" in change) {
          dropFolder(notebook, change.path);
          continue;
        }
        const existing = folders.get(rowKey({ notebook, path: change.path }));
        if (existing) {
          existing.base = change.base;
          if (change.trashed !== undefined) existing.trashed = change.trashed || undefined;
          // Changed in the notebook since it was deleted here: the notebook's version wins, and the folder is back.
          delete existing.deleted;
        }
        putFolder(existing ?? { notebook, path: change.path, base: change.base, ...(change.trashed ? { trashed: change.trashed } : {}) });
      }
      for (const change of changes) {
        if ("remove" in change) {
          entries.delete(change.id);
          continue;
        }
        const existing = entries.get(change.id);
        if (existing) {
          existing.row.base = change.base;
          existing.row.path = change.device.path;
          existing.row.text = change.device.text;
          // Changed in the notebook since it was deleted here: the notebook's version wins, and the note is back.
          delete existing.row.deleted;
          if (existing.parsed.text !== existing.row.text) existing.parsed = parse(existing.row.text);
        } else {
          const row: NoteRow = {
            key: change.id,
            notebook,
            path: change.device.path,
            text: change.device.text,
            revision: 0,
            base: change.base,
          };
          entries.set(change.id, { row, persisted: 0, parsed: parse(row.text) });
        }
      }
      if (head !== null) setHead(notebook, head);
      changed(
        changes.map((change) => change.id),
        { folders: folderChanges.length > 0 },
      );
    },

    applyPush: (notebook, head, pushed, landedFolders = [], removed = { notes: [], folders: [] }) => {
      const keys: string[] = [];
      for (const { id, base } of pushed) {
        const entry = entries.get(id);
        if (!entry) continue;
        entry.row.base = { ...base };
        keys.push(id);
      }
      for (const path of landedFolders) {
        const row = folders.get(rowKey({ notebook, path }));
        if (!row) continue;
        row.base = path;
        putFolder(row);
      }
      for (const id of removed.notes) {
        if (entries.get(id)?.row.deleted) {
          entries.delete(id);
          keys.push(id);
        }
      }
      for (const path of removed.folders) {
        if (folders.get(rowKey({ notebook, path }))?.deleted) dropFolder(notebook, path);
      }
      // The push has said what it did; the next one starts its own account.
      folderMoves.delete(notebook);
      setHead(notebook, head);
      changed(keys, { folders: landedFolders.length > 0 || removed.folders.length > 0 });
    },

    purge: (notebook, before) =>
      deleteTrashed(
        notebook,
        (trashed) => {
          const due = purgeTime(trashed);
          return due !== null && due <= before;
        },
        false,
      ),

    pendingAttachments: (notebook) =>
      [...attachments.values()]
        .filter((row) => row.notebook === notebook && !row.synced && !row.failed)
        .map(({ path, type, bytes, sha }) => ({ path, type, bytes, sha })),

    recordAttachmentBlob: (notebook, path, sha) => {
      const row = attachments.get(rowKey({ notebook, path }));
      if (!row || row.sha === sha) return;
      row.sha = sha;
      queues.attachments.put(rowKey(row));
      schedule();
    },

    failAttachment: (notebook, path, reason) => {
      const row = attachments.get(rowKey({ notebook, path }));
      if (!row || row.synced || row.failed === reason) return;
      row.failed = reason;
      queues.attachments.put(rowKey(row));
      publish([], 0, { attachments: true });
      schedule();
    },

    applyAttachmentPush: (notebook, paths) => {
      for (const path of paths) {
        const row = attachments.get(rowKey({ notebook, path }));
        if (!row || row.synced) continue;
        row.synced = true;
        queues.attachments.put(rowKey(row));
      }
      schedule();
    },

    conflicts: memory.conflictViews,
    addConflicts: memory.addConflicts,
    // The one change made on this device that comes this way: the member dismissed it.
    dismissConflict: (copyId) => memory.local(() => memory.dropConflicts([copyId])),
  };

  function setHead(notebook: string, head: string) {
    const row = notebooks.get(notebook);
    if (!row) return;
    row.head = head;
    queues.notebooks.put(notebook);
  }

  return ledger;
}

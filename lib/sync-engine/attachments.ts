import { attachmentLink } from "@/lib/attachments";
import type { DeviceStore } from "@/lib/device-store";
import { formatCount } from "@/lib/format";
import { RemoteError, type FileChange, type NotebookRef, type Remote } from "@/lib/remote";
import type { ChangeUnit } from "./batches";

/** The attachments a push adds to the notebook, ready to go into its commit. */
export interface AttachmentsPush {
  /** One `{ path, sha }` change per attachment, naming the blob that holds its bytes. */
  changes: FileChange[];
  paths: string[];
}

/**
 * Gets every attachment pending on this device into GitHub as a blob, so the
 * next commit can name it beside the notes that embed it. Bytes stored by an
 * earlier attempt (a push that lost the race, or was interrupted) are not sent
 * again: the store remembers their blob SHA. One the deployment refuses for
 * good (over its size limit) is marked failed in the store and left out, so
 * the notes still go: sending it again would only be refused again.
 */
export async function stageAttachments(
  store: DeviceStore,
  remote: Remote,
  notebook: string,
  ref: NotebookRef,
): Promise<AttachmentsPush> {
  const push: AttachmentsPush = { changes: [], paths: [] };
  for (const attachment of store.sync.pendingAttachments(notebook)) {
    let { sha } = attachment;
    if (!sha) {
      try {
        sha = await remote.storeAttachment(ref, { type: attachment.type, bytes: attachment.bytes });
      } catch (error) {
        if (!(error instanceof RemoteError) || error.kind !== "refused") throw error;
        store.sync.failAttachment(notebook, attachment.path, error.message);
        continue;
      }
      store.sync.recordAttachmentBlob(notebook, attachment.path, sha);
    }
    push.changes.push({ path: attachment.path, sha });
    push.paths.push(attachment.path);
  }
  return push;
}

/**
 * The push's units with its attachments added: each attachment joins the
 * unit of the note that embeds it, so the two land in the same commit however
 * many commits the push takes; an attachment no note in the push embeds goes
 * on its own.
 */
export function attachmentUnits(units: readonly ChangeUnit[], attachments: AttachmentsPush): ChangeUnit[] {
  const pending = new Map(attachments.changes.map((change) => [change.path, change]));
  const joined = units.map((unit) => {
    const embedded = [...pending.values()].filter((change) =>
      unit.notes.some((note) => note.text.includes(attachmentLink(change.path))),
    );
    if (embedded.length === 0) return unit;
    for (const change of embedded) pending.delete(change.path);
    return { notes: unit.notes, changes: [...unit.changes, ...embedded] };
  });
  return [...joined, ...[...pending.values()].map((change) => ({ notes: [], changes: [change] }))];
}

/**
 * The commit message with its attachments: `Update "Trip notes" and add 2
 * attachments`, or `Add 1 attachment` when no note changed.
 */
export function withAttachments(message: string, changedNotes: number, attachments: AttachmentsPush): string {
  const count = attachments.paths.length;
  if (count === 0) return message;
  const added = `add ${formatCount(count, "attachment")}`;
  if (changedNotes === 0) return added.charAt(0).toUpperCase() + added.slice(1);
  return `${message} and ${added}`;
}

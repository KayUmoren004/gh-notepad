/**
 * Share links (ticket #14, ADR 0004, ADR 0006): a read-only published copy of
 * one note, under an unguessable share id, served at `/s/<id>` without a
 * session.
 *
 * - `newShareId` makes the id (128 random bits); `isShareId` checks the shape.
 * - `renderShareHtml` turns the note's Markdown into HTML with nothing unsafe
 *   in it: raw HTML shown as text, links limited to the web and mail, images
 *   limited to the notebook's attachments (pointed at the published copies)
 *   and the web.
 * - Each id has one share record in the share store (`record.ts`): the
 *   notebook it belongs to, for good (GitHub's repository id, so a rename or
 *   transfer changes nothing), and whether its link is published, taken down
 *   or stopped. Every change to it is a conditional write, so the guarantees
 *   below rest only on the store's read-after-write on one key and its
 *   conditional writes, never on listing.
 * - `notebookKey` names a notebook for good, from its repository id.
 * - `publishShare` reads the note at its notebook's head on GitHub, renders
 *   it, copies the attachments it uses under a fresh copy key and switches the
 *   record to that copy, unless the record changed since the publish read it
 *   (never for a note in the Trash, an id of another notebook's, or a stopped
 *   one). Losing to a take-down it answers `taken-down` and nothing goes up;
 *   losing to another publish it starts again. A publish only ever removes
 *   the copy it wrote, or the one it replaced.
 * - `takeDownShare` switches the record to taken down (restorable: the note
 *   moved to the Trash) or, `forGood`, to stopped (the member stopped sharing,
 *   or no note carries the id any more), then removes the copy. Once it has
 *   returned nothing is served under the id, and no publish already on its way
 *   can bring the copy back. One notebook can never publish under, take down
 *   or stop another's id. A record that can't be read counts as stopped.
 * - `readSharedNote` and `readSharedFile` read what the record names, for the
 *   public page and its attachments.
 * - Neither the copy nor the page ever includes another note, the
 *   frontmatter, or a private attachment URL.
 * - `sharePath` and `shareUrl` name the public page.
 *
 * `notebookKey`, publishing, taking down and reading are server-only and live
 * in a second entry file, `lib/share/server.ts`, which server code imports by
 * path; this file is safe for the client (the share dialog makes ids here).
 */
export { renderShareHtml, type RenderedShare, type RenderOptions } from "./render";
export { isShareId, newShareId } from "./share-id";
export { sharePath, shareUrl } from "./urls";

import type { NextRequest } from "next/server";
import { isAttachmentPath } from "@/lib/attachments";
import { isShareId } from "@/lib/share";
import { readSharedFile } from "@/lib/share/server";
import { shareStoreFromEnv } from "@/lib/share-store";

/**
 * An attachment of a shared note, from its published copy: `/s/<id>/attachments/<name>`.
 * Only attachments are served this way; the copy's other files are the page's business.
 * Sandboxed and never sniffed, so an SVG opened on its own can't run scripts against the app.
 */
export async function GET(_request: NextRequest, context: RouteContext<"/s/[id]/[...file]">) {
  const { id, file } = await context.params;
  const path = file.join("/");
  if (!isShareId(id) || !isAttachmentPath(path)) return new Response(null, { status: 404 });
  const store = shareStoreFromEnv();
  const stored = store ? await readSharedFile(store, id, path) : null;
  if (!stored) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(stored.bytes), {
    headers: {
      "content-type": stored.contentType,
      "content-length": String(stored.bytes.byteLength),
      // Never kept by a cache: once the link is taken down, its images are gone too.
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "x-robots-tag": "noindex",
    },
  });
}

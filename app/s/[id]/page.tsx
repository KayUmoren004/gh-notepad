import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SharedNoteView } from "@/components/share/shared-note-view";
import { isShareId, SHARE_NOTE_FILE, type PublishedNote } from "@/lib/share";
import { shareStoreFromEnv } from "@/lib/share-store";

// Every visit reads the store: a republished or revoked note shows at once.
export const dynamic = "force-dynamic";

/** The published copy under `id`, or `null` when there is none (or the id isn't even one). */
async function publishedNote(id: string): Promise<PublishedNote | null> {
  if (!isShareId(id)) return null;
  const file = await shareStoreFromEnv()?.get(id, SHARE_NOTE_FILE);
  if (!file) return null;
  try {
    return JSON.parse(new TextDecoder().decode(file.bytes)) as PublishedNote;
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: PageProps<"/s/[id]">): Promise<Metadata> {
  const { id } = await params;
  const note = await publishedNote(id);
  return {
    title: note?.title ?? "No longer shared",
    description: note ? "A note shared from Notepad." : "This note is no longer shared.",
    robots: { index: false, follow: false },
    openGraph: { type: "article", title: note?.title ?? "No longer shared", description: "A note shared from Notepad." },
  };
}

/**
 * A shared note, for anyone with the link: the title and rendered body as
 * last synced, with its images, in the app's reading layout. Nothing here
 * needs a session or touches GitHub; the copy comes from the share store.
 */
export default async function SharePage({ params }: PageProps<"/s/[id]">) {
  const { id } = await params;
  const note = await publishedNote(id);
  if (!note) notFound();
  return <SharedNoteView title={note.title} html={note.html} updated={note.updated} />;
}

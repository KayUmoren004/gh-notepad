import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { NotesApp } from "@/components/notes/notes-app";
import { getNotesMember } from "@/lib/auth";
import { devDataToggle } from "@/lib/dev-fixtures/gate";
import { sharingAvailable } from "@/lib/share-store";

export const metadata: Metadata = { title: "Notes" };

/**
 * The app. `/notes` is the notebook tree with nothing open; `/notes/<id>` is
 * a note, by its id, so the link survives renames. Both render the same shell,
 * which reads the id from the URL: switching notes is a history entry, not a
 * page load, and the device store stays open throughout.
 *
 * With no session, the notes of whoever last signed in on this browser (and
 * didn't sign out) still open: this is the sign-in-again screen. Sync finds
 * the session gone and asks them to sign in again, while they keep reading
 * and writing on the device. With no one to open, the landing page.
 */
export default async function NotesPage({ params }: PageProps<"/notes/[[...note]]">) {
  const member = await getNotesMember();
  if (!member) redirect("/");
  const { note } = await params;
  if (note && note.length > 1) notFound();
  const devData = await devDataToggle();

  return (
    <div data-app-shell className="flex h-dvh overflow-hidden px-safe">
      <NotesApp
        member={{ id: member.id, login: member.login, avatarUrl: member.avatarUrl }}
        devData={devData}
        sharing={sharingAvailable()}
      />
    </div>
  );
}

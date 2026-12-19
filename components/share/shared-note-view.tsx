import Link from "next/link";

/** `3 Nov 2026`, or nothing for a timestamp that isn't one. */
function updatedOn(updated: string | null): { machine: string; human: string } | null {
  if (!updated) return null;
  const date = new Date(updated);
  if (Number.isNaN(date.getTime())) return null;
  return { machine: date.toISOString(), human: new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(date) };
}

/**
 * The share page's layout (`/s/<id>`): the note's title, when it was last
 * updated, and its body as rendered on publish. Also rendered by `/dev/share`
 * with fixture data, so worst-case titles and bodies can be checked here.
 */
export function SharedNoteView({ title, html, updated: updatedAt }: { title: string; html: string; updated: string | null }) {
  const updated = updatedOn(updatedAt);
  return (
    <div className="flex min-h-dvh flex-col px-safe">
      <main className="mx-auto w-full max-w-2xl flex-1 px-6 pt-10 pt-safe pb-16 md:pt-16">
        <article>
          <header className="flex flex-col gap-2">
            <h1 className="text-3xl font-semibold tracking-tight text-balance wrap-anywhere">{title}</h1>
            {updated && (
              <p className="text-sm text-muted-foreground">
                Updated <time dateTime={updated.machine}>{updated.human}</time>
              </p>
            )}
          </header>
          {/* The HTML was rendered on publish with nothing a note could carry onto a public page (lib/share). */}
          <div className="rich-text mt-8" dangerouslySetInnerHTML={{ __html: html }} />
        </article>
      </main>
      <footer className="mx-auto w-full max-w-2xl px-6 pb-8 pb-safe text-sm text-muted-foreground">
        <Link href="/" className="underline decoration-muted-foreground/60 underline-offset-2 hover:text-foreground">
          Shared from Notepad
        </Link>
      </footer>
    </div>
  );
}

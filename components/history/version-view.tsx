"use client";

import { ChevronLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { useNotepad } from "@/components/notes/notepad-provider";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { Note } from "@/lib/device-store";
import type { Version } from "@/lib/history";
import { whenLabel } from "./format";
import { LineDiff } from "./line-diff";
import { Notice } from "./notice";
import type { History } from "./use-history";
import { VersionPreview } from "./version-preview";

type Loaded = { status: "loading" } | { status: "ready"; body: string } | { status: "missing" } | { status: "offline" } | { status: "failed" };

/** One version of the note: its preview, its changes against the note as it is now, and restoring it. */
export function VersionView({
  note,
  version,
  history,
  onBack,
  imageSrc,
}: {
  note: Note;
  version: Version;
  history: History;
  onBack: () => void;
  imageSrc?: (src: string) => string;
}) {
  const { store } = useNotepad();
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [tab, setTab] = useState<"preview" | "changes">("preview");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let cancelled = false;
    history.bodyAt(version).then(
      (body) => {
        if (!cancelled) setLoaded(body === null ? { status: "missing" } : { status: "ready", body });
      },
      (error: unknown) => {
        if (cancelled) return;
        const offline = error instanceof Error && "kind" in error && error.kind === "offline";
        setLoaded({ status: offline ? "offline" : "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [history, version]);

  const same = loaded.status === "ready" && loaded.body === note.body;

  function restore() {
    if (loaded.status !== "ready") return;
    store.editBody(note.id, loaded.body);
    setConfirming(false);
    onBack();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 px-2 pt-1">
        <Button variant="ghost" size="sm" className="-ml-1 min-w-0 pl-1 text-muted-foreground" onClick={onBack}>
          <ChevronLeft aria-hidden className="size-5!" />
          <span className="truncate text-sm">Versions</span>
        </Button>
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-4 pt-1 pb-3">
        <p className="min-w-0">
          <span className="block truncate text-sm font-medium">{whenLabel(version.date)}</span>
          <span className="block truncate text-xs text-muted-foreground" title={version.message}>
            {version.message || "No message"}
          </span>
        </p>
        <div role="group" aria-label="Show" className="inline-flex h-8 w-fit items-center rounded-lg bg-muted p-0.5 pointer-coarse:h-10">
          {(["preview", "changes"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={tab === option}
              onClick={() => setTab(option)}
              className="pressable h-full rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs"
            >
              {option === "preview" ? "Preview" : "Changes"}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t">
        {loaded.status === "loading" && (
          <div aria-busy="true" className="flex min-h-32 flex-col gap-2 px-4 py-3">
            <div className="h-4 w-3/4 animate-pulse rounded bg-muted/60" />
            <div className="h-4 w-full animate-pulse rounded bg-muted/60" />
            <div className="h-4 w-5/6 animate-pulse rounded bg-muted/60" />
          </div>
        )}
        {loaded.status === "offline" && <Notice title="History needs a connection">This version hasn&apos;t been opened on this device yet.</Notice>}
        {loaded.status === "failed" && <Notice title="This version couldn&apos;t be loaded" />}
        {loaded.status === "missing" && <Notice title="This version has no text">The note didn&apos;t exist at this point.</Notice>}
        {loaded.status === "ready" &&
          (tab === "preview" ? (
            <div className="px-4 py-3">
              {loaded.body.trim() === "" ? (
                <p className="text-sm text-muted-foreground">Empty note</p>
              ) : (
                <VersionPreview markdown={loaded.body} imageSrc={imageSrc} />
              )}
            </div>
          ) : (
            <div className="py-2">
              <LineDiff before={loaded.body} after={note.body} />
            </div>
          ))}
      </div>

      <div className="shrink-0 border-t px-3 pt-3 pb-safe-3">
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogTrigger
            render={<Button variant="outline" className="w-full" />}
            disabled={loaded.status !== "ready" || same}
            title={same ? "The note already has this text" : undefined}
          >
            Restore this version
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Restore this version?</AlertDialogTitle>
              <AlertDialogDescription>
                The note&apos;s text becomes the version from {whenLabel(version.date).toLowerCase()}. Nothing is lost:
                the restore syncs as a new version, and the note&apos;s history keeps every version before it.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={restore}>Restore</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}

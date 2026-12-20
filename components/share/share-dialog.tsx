"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNote, useNotepad, useSyncStatus } from "@/components/notes/notepad-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isOffline, problemOf, RemoteError } from "@/lib/remote";
import { newShareId, sharePath } from "@/lib/share";
import { useSharingAvailable } from "./sharing-available";

/** How long the copy button says "Copied". */
const COPIED_MS = 1_500;

type Phase = "idle" | "creating" | "confirming" | "stopping";

export interface ShareDialogProps {
  noteId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function shareProblem(error: unknown, fallback: string): string {
  if (isOffline(error)) return "You're offline";
  if (error instanceof RemoteError && error.kind === "signed-out") return "Sign in again first";
  return problemOf(error, fallback);
}

/**
 * The share dialog for one note: its sharing state, the link with a copy
 * button once shared, and a way to stop sharing. Creating a link writes the
 * share id into the note and syncs, so the published copy exists before the
 * link is shown; stopping deletes the copy first, then the id.
 */
export function ShareDialog({ noteId, open, onOpenChange }: ShareDialogProps) {
  const { store, engine } = useNotepad();
  const note = useNote(noteId);
  const sync = useSyncStatus();
  const available = useSharingAvailable();
  const [phase, setPhase] = useState<Phase>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const linkField = useRef<HTMLInputElement>(null);

  /** Closing forgets the dialog's transient state: a confirmation left open, a problem, "Copied". */
  function changeOpen(next: boolean) {
    if (!next) {
      setPhase("idle");
      setProblem(null);
      setCopied(false);
    }
    onOpenChange(next);
  }

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!note) return null;
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const link = note.share ? `${origin}${sharePath(note.share)}` : null;
  const shared = link !== null && phase !== "creating";
  const current = note.synced && sync.state !== "syncing";

  async function create() {
    setProblem(null);
    setPhase("creating");
    store.setShare(noteId, newShareId());
    try {
      await engine.sync();
    } catch (error) {
      // The link exists on the note already; the copy is published by the sync that gets through.
      setProblem(`${shareProblem(error, "The link couldn't be published yet")}; it's published when this note next syncs`);
    }
    setPhase("idle");
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      // A browser that refuses the clipboard still lets the member copy the selected text.
      linkField.current?.focus();
      linkField.current?.select();
      setProblem("The browser wouldn't copy; the link is selected for you to copy");
    }
  }

  async function stop() {
    if (!note?.share) return;
    const share = note.share;
    setProblem(null);
    setPhase("stopping");
    try {
      if ((await engine.stopSharing(noteId)) === "other-notebook") {
        // The id is gone from the note: name it here, so whoever runs the other notebook can stop it.
        setProblem(`The share link is still up: it belongs to another notebook, and anyone who can edit that notebook can stop sharing it. Its share id, ${share}, was removed from this note.`);
      }
      engine.requestSync();
    } catch (error) {
      setProblem(`Couldn't stop sharing: ${shareProblem(error, "try again")}`);
    }
    setPhase("idle");
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share</DialogTitle>
          <DialogDescription>
            Anyone with the link can read this note. They can&apos;t change it, and they don&apos;t need to sign in.
          </DialogDescription>
        </DialogHeader>

        {shared ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Input
                ref={(field) => {
                  linkField.current = field;
                  // Scrolled to its end: the share id is the part that tells one link from another, not the origin.
                  if (field) field.scrollLeft = field.scrollWidth;
                }}
                readOnly
                value={link}
                aria-label="Share link"
                onFocus={(event) => event.currentTarget.select()}
                className="min-w-0 flex-1 font-mono"
              />
              <Button variant="outline" onClick={copy} className="w-24 shrink-0" aria-live="polite">
                {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              {phase === "confirming"
                ? "The link stops working for everyone who has it."
                : current
                  ? "The link shows the note as last synced."
                  : "The link updates when this note syncs."}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{phase === "creating" ? "Creating the link…" : "Not shared"}</p>
        )}

        {!available && (
          <p role="note" className="text-sm text-muted-foreground">
            Sharing isn&apos;t available on this deployment: it needs Vercel Blob storage, which the owner hasn&apos;t set up.
            {shared && " This note's link doesn't work here; stopping sharing removes it from the note."}
          </p>
        )}

        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}

        <DialogFooter>
          {!shared ? (
            <Button onClick={create} disabled={phase === "creating" || !available}>
              {phase === "creating" ? "Creating link…" : "Create link"}
            </Button>
          ) : phase === "confirming" ? (
            <>
              <Button variant="outline" onClick={() => setPhase("idle")}>
                Keep sharing
              </Button>
              <Button variant="destructive" onClick={stop}>
                Stop sharing
              </Button>
            </>
          ) : (
            <Button variant="destructive" onClick={() => setPhase("confirming")} disabled={phase === "stopping"}>
              {phase === "stopping" ? "Stopping…" : "Stop sharing"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

"use client";

import { ChevronDown, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useNotepad } from "@/components/notes/notepad-provider";
import { DESKTOP, TopBar, useMediaQuery, usePresence } from "@/components/shell";
import { Button } from "@/components/ui/button";
import type { Note } from "@/lib/device-store";
import type { EditingSession, Version } from "@/lib/history";
import { cn } from "@/lib/utils";
import { changesLabel, sessionLabel, timeLabel, whenLabel } from "./format";
import { Notice } from "./notice";
import { useHistory, type History } from "./use-history";
import { VersionView } from "./version-view";

export interface HistoryPanelProps {
  note: Note;
  open: boolean;
  /** Opened or closed from the keyboard: no animation. */
  instant?: boolean;
  /** Closes the panel; from the keyboard (`instant`), without the slide. */
  onClose: (options?: { instant?: boolean }) => void;
  /** Where the preview loads images from, as the editor does. */
  imageSrc?: (src: string) => string;
}

/**
 * A note's History: its versions grouped by editing session, each one
 * previewable, comparable with the note as it is now, and restorable. On a
 * desktop it is a side panel beside the editor; on a phone, a full-screen
 * sheet. It needs a connection; offline it says so, and shows whatever this
 * device has cached.
 */
export function HistoryPanel({ note, open, instant = false, onClose, imageSrc }: HistoryPanelProps) {
  const desktop = useMediaQuery(DESKTOP);
  const element = useRef<HTMLDivElement>(null);
  // The desktop panel slides out in `--duration-base`; the phone sheet in `--duration-enter`.
  const { mounted, shown } = usePresence(open, instant, element, desktop ? "--duration-base" : "--duration-enter");
  if (!mounted) return null;

  const content = <HistoryContent key={note.id} note={note} desktop={desktop} onClose={onClose} imageSrc={imageSrc} />;

  if (desktop) {
    return (
      <div
        ref={element}
        data-shown={shown || undefined}
        data-instant={instant || undefined}
        className={cn(
          "w-0 shrink-0 overflow-hidden",
          "transition-[width] duration-(--duration-base) ease-out motion-reduce:transition-none data-[instant]:transition-none",
          "data-[shown]:w-80",
        )}
      >
        <aside
          aria-label="History"
          className={cn(
            "flex h-full w-80 translate-x-full flex-col border-l bg-card opacity-0",
            "transition-[translate,opacity] duration-(--duration-base) ease-out motion-reduce:translate-x-0 motion-reduce:transition-[opacity] in-data-[instant]:transition-none",
            "in-data-[shown]:translate-x-0 in-data-[shown]:opacity-100",
          )}
        >
          {content}
        </aside>
      </div>
    );
  }

  return (
    <div
      ref={element}
      role="dialog"
      aria-modal="true"
      aria-label="History"
      data-shown={shown || undefined}
      data-instant={instant || undefined}
      className={cn(
        "fixed inset-0 z-40 flex translate-x-(--push-offset) flex-col bg-background opacity-0",
        "transition-[translate,opacity] duration-(--duration-enter) ease-drawer data-[instant]:transition-none",
        "data-[shown]:translate-x-0 data-[shown]:opacity-100",
      )}
    >
      {content}
    </div>
  );
}

type View = { kind: "list" } | { kind: "version"; version: Version };

function HistoryContent({
  note,
  desktop,
  onClose,
  imageSrc,
}: {
  note: Note;
  desktop: boolean;
  onClose: HistoryPanelProps["onClose"];
  imageSrc?: (src: string) => string;
}) {
  const history = useHistory(note, true);
  const [view, setView] = useState<View>({ kind: "list" });
  const heading = useRef<HTMLHeadingElement>(null);

  // Focus lands on the heading, so the panel is announced and Escape works from the start.
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    if (view.kind === "version") setView({ kind: "list" });
    else onClose({ instant: true });
  }

  const back = useCallback(() => setView({ kind: "list" }), []);

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={onKeyDown}>
      {desktop ? (
        <header className="flex h-12 shrink-0 items-center gap-1 pr-2 pl-3">
          <h2 ref={heading} tabIndex={-1} className="min-w-0 flex-1 truncate text-sm font-medium outline-none">
            History
          </h2>
          <Button variant="ghost" size="icon-sm" aria-label="Close history" title="Close history" className="text-muted-foreground" onClick={(event) => onClose({ instant: event.detail === 0 })}>
            <X aria-hidden />
          </Button>
        </header>
      ) : (
        <TopBar onBack={onClose} backLabel="Note">
          <h2 ref={heading} tabIndex={-1} className="truncate text-sm font-medium outline-none">
            History
          </h2>
        </TopBar>
      )}
      {view.kind === "list" ? (
        <VersionList history={history} onSelect={(version) => setView({ kind: "version", version })} />
      ) : (
        <VersionView
          key={view.version.commit}
          note={note}
          version={view.version}
          history={history}
          onBack={back}
          imageSrc={imageSrc}
        />
      )}
    </div>
  );
}

function VersionList({ history, onSelect }: { history: History; onSelect: (version: Version) => void }) {
  const { state } = history;
  const { store } = useNotepad();
  const { sessions } = state;

  if (state.kind === "loading" && sessions.length === 0) {
    return (
      <ul aria-busy="true" aria-label="Loading history" className="flex flex-col gap-px px-3 py-2">
        {Array.from({ length: 4 }, (_, index) => (
          <li key={index} className="h-12 animate-pulse rounded-md bg-muted/60" style={{ animationDelay: `${index * 80}ms` }} />
        ))}
      </ul>
    );
  }
  if (state.kind === "offline" && sessions.length === 0) {
    return <Notice title="History needs a connection">Versions you have looked at on this device stay available offline.</Notice>;
  }
  if (state.kind === "failed" && sessions.length === 0) {
    return (
      <Notice
        title={state.message}
        action={
          <Button variant="outline" size="sm" className="mt-2" onClick={history.refresh}>
            Try again
          </Button>
        }
      />
    );
  }
  if (sessions.length === 0) {
    return <Notice title="No versions yet">A version is made each time the note syncs.</Notice>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {state.kind === "offline" && (
        <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-pretty text-muted-foreground">
          History needs a connection · showing the versions this device has
        </p>
      )}
      <ul aria-label="Versions" className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-1 pb-safe-1">
        {sessions.map((session) => (
          <EditingSessionRow key={session.versions[0].commit} session={session} login={store.account.login} onSelect={onSelect} />
        ))}
      </ul>
    </div>
  );
}

// `w-full`: a button sizes to its content even as a block, so a long message would widen it instead of truncating.
const rowClass =
  "pressable flex w-full min-w-0 flex-1 flex-col gap-0.5 rounded-md px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:py-2.5";

function EditingSessionRow({ session, login, onSelect }: { session: EditingSession; login: string; onSelect: (version: Version) => void }) {
  const [expanded, setExpanded] = useState(false);
  const latest = session.versions[0];
  const several = session.versions.length > 1;
  const by = (version: Version) => (version.author && version.author !== login ? ` · by ${version.author}` : "");

  return (
    <li className="px-2">
      <div className="flex items-stretch gap-0.5">
        <button type="button" className={rowClass} onClick={() => onSelect(latest)}>
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-sm">{whenLabel(session.latest)}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{changesLabel(session.versions.length)}</span>
          </span>
          <span className="truncate text-xs text-muted-foreground" title={latest.message}>
            {latest.message || "No message"}
            {by(latest)}
          </span>
          <span className="sr-only">{sessionLabel(session)}</span>
        </button>
        {several && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "Hide this session's changes" : "Show this session's changes"}
            className="pressable flex w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDown aria-hidden className={cn("size-4 transition-transform duration-(--duration-fast) ease-out", expanded && "rotate-180")} />
          </button>
        )}
      </div>
      {several && expanded && (
        <ul aria-label={`Changes ${whenLabel(session.latest)}`} className="mb-1 ml-3 border-l pl-1">
          {session.versions.map((version) => (
            <li key={version.commit}>
              <button type="button" className={cn(rowClass, "py-1.5")} onClick={() => onSelect(version)}>
                <span className="truncate text-xs">
                  <span className="text-muted-foreground tabular-nums">{timeLabel(version.date)}</span>
                  {" · "}
                  {version.message || "No message"}
                  {by(version)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

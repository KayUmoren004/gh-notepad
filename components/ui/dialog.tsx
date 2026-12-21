"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { trackInputModality } from "@/components/ui/input-modality";
import { claimTypeAhead, initialTextField } from "@/components/ui/type-ahead";
import { cn } from "@/lib/utils";

/*
 * A modal dialog on Base UI, styled like `alert-dialog.tsx`: centred (modals
 * keep their origin at the centre), fading and scaling in over the motion
 * tokens' durations, a fade alone under reduced motion. Opened or closed
 * from the keyboard (the command palette included), it appears and goes at once.
 * A dialog that opens on a text field keeps the keys typed before focus gets
 * there for that field (`claimTypeAhead`).
 */
trackInputModality();

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/10 duration-(--duration-fast) ease-out supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 in-data-[input=keyboard]:animate-none!",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ref,
  ...props
}: DialogPrimitive.Popup.Props & { showCloseButton?: boolean }) {
  // Only where Base UI picks the initial focus: the first focusable element, which this looks for too.
  const ownFocus = props.initialFocus !== undefined;
  const popupRef = React.useCallback(
    (popup: HTMLDivElement | null) => {
      const field = popup && !ownFocus ? initialTextField(popup) : null;
      const release = popup && field ? claimTypeAhead(field, popup) : undefined;
      // The caller's ref gets the popup too: `ref` is taken out of the props, which would otherwise replace this one.
      // A ref returning a cleanup (React 19) is detached by it; an inline callback ref re-runs this on each render.
      let detach: (() => void) | undefined;
      if (typeof ref === "function") {
        const cleanup = ref(popup);
        detach = typeof cleanup === "function" ? cleanup : () => void ref(null);
      } else if (ref) {
        ref.current = popup;
        detach = () => void (ref.current = null);
      }
      return () => {
        release?.();
        detach?.();
      };
    },
    [ownFocus, ref],
  );
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup
        ref={popupRef}
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-xl bg-background p-4 ring-1 ring-foreground/10 outline-none",
          "max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain",
          "duration-(--duration-base) ease-out data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          "motion-reduce:data-open:zoom-in-100 motion-reduce:data-closed:zoom-out-100 in-data-[input=keyboard]:animate-none!",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={<Button variant="ghost" size="icon-sm" className="absolute top-2 right-2 text-muted-foreground" />}
          >
            <XIcon aria-hidden />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("flex flex-col gap-1 pr-8 text-left", className)} {...props} />;
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn("text-sm font-medium", className)} {...props} />;
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-pretty text-muted-foreground", className)}
      {...props}
    />
  );
}

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger };

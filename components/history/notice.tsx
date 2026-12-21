import type { ReactNode } from "react";

/** A quiet notice standing in for the list, sized so the panel never jumps. */
export function Notice({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className="flex min-h-40 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
      <p className="text-sm font-medium text-pretty">{title}</p>
      {children && <p className="text-sm text-pretty text-muted-foreground">{children}</p>}
      {action}
    </div>
  );
}

import { createLink } from "@tanstack/react-router";
import type { ComponentProps, ReactNode } from "react";

/** A row of links where one is the current view. */
export function PillNav({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav aria-label={label} className="inline-flex items-center gap-0.5 rounded-full bg-card p-1">
      {children}
    </nav>
  );
}

export const PillLink = createLink(function PillAnchor({
  current,
  children,
  ...props
}: ComponentProps<"a"> & { current: boolean }) {
  return (
    <a
      {...props}
      aria-current={current ? "page" : undefined}
      className="inline-flex h-8 items-center gap-2 rounded-full px-4 text-[13px] font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-[current=page]:bg-secondary aria-[current=page]:text-foreground [&_svg]:size-3.5"
    >
      {children}
    </a>
  );
});

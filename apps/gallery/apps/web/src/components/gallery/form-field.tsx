import { Label } from "@aqt/ui/components/label";
import { cn } from "@aqt/ui/lib/utils";
import type { ReactNode } from "react";

export function FormField({
  id,
  label,
  hint,
  error,
  className,
  children,
}: {
  id?: string;
  label: ReactNode;
  hint?: string;
  error?: string | null;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <Label htmlFor={id} className="text-muted-foreground">
        {label}
        {hint ? <span className="font-normal text-muted-foreground/60">{hint}</span> : null}
      </Label>
      {children}
      {error ? <p className="text-[12px] text-destructive">{error}</p> : null}
    </div>
  );
}

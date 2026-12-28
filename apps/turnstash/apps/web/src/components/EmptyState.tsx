import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@aqt/ui/components/empty";
import { cn } from "cn";
import type { ComponentType, ReactNode } from "react";

export const EmptyState = ({
  Icon,
  title,
  description,
  className,
  children,
}: {
  readonly Icon: ComponentType;
  readonly title: string;
  readonly description: ReactNode;
  readonly className?: string;
  readonly children?: ReactNode;
}) => (
  <Empty className={cn("border border-dashed", className)}>
    <EmptyHeader>
      <EmptyMedia variant="icon">
        <Icon />
      </EmptyMedia>
      <EmptyTitle>{title}</EmptyTitle>
      <EmptyDescription>{description}</EmptyDescription>
    </EmptyHeader>
    {children !== undefined && <EmptyContent>{children}</EmptyContent>}
  </Empty>
);

export const SyncHint = () => (
  <code className="rounded-md bg-muted px-2 py-1 font-mono text-xs">turnstash sync</code>
);
